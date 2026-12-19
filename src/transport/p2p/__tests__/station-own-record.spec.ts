import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EufyDevice } from "../../../core/types.js";
import { DatabaseReadTimeoutError } from "../p2p-session.js";
import type { P2PRouterDeps } from "../command-router.js";

/** Every `P2PSession` the router constructed, in order — reset per test by the `beforeEach` below. */
const opened: Array<{ stationSn: string; p2pDid: string; dskKey?: string }> = [];

vi.mock("../p2p-session.js", async (importOriginal) => {
  const { EventEmitter } = await import("node:events");
  class FakeP2PSession extends EventEmitter {
    isConnected = true;
    close = vi.fn(async () => {});
    queryRecordPage = vi.fn().mockResolvedValue([]);
    hasLevel2Key = false;
    constructor(opts: { stationSn: string; p2pDid: string; dskKey?: string }) {
      super();
      opened.push({ stationSn: opts.stationSn, p2pDid: opts.p2pDid, dskKey: opts.dskKey });
    }
    connect = vi.fn(async () => {});
  }
  return { ...(await importOriginal<typeof import("../p2p-session.js")>()), P2PSession: FakeP2PSession };
});

const { P2PCommandRouter } = await import("../command-router.js");

const STATION_SN = "T8010P0000000000";
const ATTACHED_SN = "T8210P0000000001";
const STATION_DID = "XXXXXXX-000000-XXXXX";
const ATTACHED_DID = "YYYYYYY-000000-YYYYY";
const DSK_KEY = "0".repeat(32);

const station = {
  sn: STATION_SN,
  deviceClass: "homebase",
  api: "mega",
  realtime: "p2p",
  p2pDid: STATION_DID,
  stationSn: STATION_SN,
  category: "eufy_security",
  raw: { member: { admin_user_id: "0".repeat(40) } },
} as unknown as EufyDevice;

const attached = {
  sn: ATTACHED_SN,
  deviceClass: "camera",
  api: "mega",
  realtime: "p2p",
  p2pDid: ATTACHED_DID,
  stationSn: STATION_SN,
  raw: { parent_sn: STATION_SN, device_channel: 0, member: { admin_user_id: "0".repeat(40) } },
} as unknown as EufyDevice;

function router(devices: EufyDevice[]) {
  const errors: Error[] = [];
  const getDskKeys = vi.fn().mockResolvedValue({ [STATION_SN]: { dskKey: DSK_KEY } });
  const deps: P2PRouterDeps = {
    mega: {
      auth: { userId: "u1", authToken: "t" },
      getDskKeys,
      getCiphers: vi.fn().mockResolvedValue([]),
    } as unknown as P2PRouterDeps["mega"],
    listDevices: () => devices,
    ensureDevices: async () => {},
    onConnect: () => {},
    onClose: () => {},
    onError: (e) => errors.push(e as Error),
    onLevel2Ready: () => {},
    onFrame: () => {},
  };
  return { p2p: new P2PCommandRouter(deps), errors, getDskKeys };
}

beforeEach(() => {
  opened.length = 0;
});

/**
 * A station absent from the device list has no session to open.
 *
 * `openStation` used to fall back to the first device naming that station as its parent, and built the
 * whole session from the attached device's record — its endpoint, its addresses, its admin user id —
 * while keying the session and the DSK lookup on the absent station's serial. One connection carried
 * two identities, and the key fetch for a serial the account does not list failed best-effort and
 * silently. Reachable by construction: a tolerated per-house `get_devs_list` failure yields a subset,
 * and the backfill can only restore devices a PREVIOUS list carried, so a first fetch has nothing.
 */
describe("opening a station whose own record is absent from the device list", () => {
  it("throws instead of building the session from an attached device's record", async () => {
    const { p2p, errors } = router([attached]);

    await expect(p2p.ensureStation(STATION_SN)).rejects.toThrow(/not in the device list/);

    expect(opened).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it("still resolves the attached device to that station, so the failure names the station", async () => {
    const { p2p } = router([attached]);

    expect(p2p.stationKeyOf(ATTACHED_SN)).toBe(STATION_SN);
    await expect(p2p.deviceFor(ATTACHED_SN)).rejects.toThrow(STATION_SN);
  });
});

describe("opening a station present in the device list", () => {
  it("requests keys using the owning station's record", async () => {
    const record = { ...station, category: "eufy_care" };
    const { p2p, getDskKeys } = router([record, attached]);

    await p2p.deviceFor(ATTACHED_SN);

    expect(getDskKeys).toHaveBeenCalledExactlyOnceWith([record]);
  });

  it("dials the station's own endpoint and keys the DSK lookup on the same serial", async () => {
    const { p2p } = router([station, attached]);

    await p2p.ensureStation(STATION_SN);

    expect(opened).toEqual([{ stationSn: STATION_SN, p2pDid: STATION_DID, dskKey: DSK_KEY }]);
  });

  it("serves an attached device from its parent's session, never its own endpoint", async () => {
    const { p2p } = router([station, attached]);

    await p2p.deviceFor(ATTACHED_SN);

    expect(opened.map((o) => o.p2pDid)).toEqual([STATION_DID]);
  });
});

describe("recording page session recovery", () => {
  const page = {
    accountId: "member",
    startDate: "20260101",
    endDate: "20260201",
    startTime: "20260112120000",
    count: 20,
    timeoutMs: 12000,
  };
  const timeout = new DatabaseReadTimeoutError(STATION_SN, "history_record_info");
  const idle = () => true;

  async function connected() {
    const { p2p } = router([station, attached]);
    await p2p.ensureStation(STATION_SN);
    const session = p2p.getSessions().get(STATION_SN)!;
    return { p2p, session, read: vi.mocked(session.queryRecordPage) };
  }

  it("replaces a stale station before the first page query", async () => {
    const { p2p, session, read } = await connected();
    Object.defineProperty(session, "isClosed", { value: true });
    await expect(p2p.readRecordPage(STATION_SN, page, idle)).resolves.toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(p2p.getSessions().get(STATION_SN)!.queryRecordPage).toHaveBeenCalledExactlyOnceWith(page);
  });

  it("confirms two timeouts, retries the same page once and cools down across sessions", async () => {
    const { p2p, session, read } = await connected();
    read.mockRejectedValue(timeout);
    await expect(p2p.readRecordPage(STATION_SN, page, idle)).resolves.toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(session.close).toHaveBeenCalledTimes(1);
    const fresh = p2p.getSessions().get(STATION_SN)!;
    expect(fresh.queryRecordPage).toHaveBeenCalledExactlyOnceWith(page);
    vi.mocked(fresh.queryRecordPage).mockRejectedValue(timeout);
    await expect(p2p.readRecordPage(STATION_SN, page, idle)).rejects.toBe(timeout);
    expect(fresh.close).not.toHaveBeenCalled();
    expect(opened).toHaveLength(2);
  });

  it("does not infer timeout from text or reconnect after an empty confirmation", async () => {
    const { p2p, session, read } = await connected();
    const other = new Error(timeout.message);
    read.mockRejectedValueOnce(other).mockRejectedValueOnce(timeout).mockResolvedValueOnce([]);
    await expect(p2p.readRecordPage(STATION_SN, page, idle)).rejects.toBe(other);
    await expect(p2p.readRecordPage(STATION_SN, page, idle)).resolves.toEqual([]);
    expect(read).toHaveBeenCalledTimes(3);
    expect(session.close).not.toHaveBeenCalled();
  });

  it("leaves timeout recovery disabled without consent and never retries a failed replacement", async () => {
    const { p2p, session, read } = await connected();
    read.mockRejectedValue(timeout);
    await expect(p2p.readRecordPage(STATION_SN, page)).rejects.toBe(timeout);
    expect(read).toHaveBeenCalledTimes(1);
    expect(session.close).not.toHaveBeenCalled();
    vi.mocked(session.close).mockImplementationOnce(async () => {
      await p2p.ensureStation(STATION_SN);
      vi.mocked(p2p.getSessions().get(STATION_SN)!.queryRecordPage).mockRejectedValue(timeout);
    });
    await expect(p2p.readRecordPage(STATION_SN, page, idle)).rejects.toBe(timeout);
    expect(opened).toHaveLength(2);
    expect(p2p.getSessions().get(STATION_SN)!.queryRecordPage).toHaveBeenCalledTimes(1);
  });

  it("checks external streams again immediately before closing", async () => {
    const { p2p, session, read } = await connected();
    read.mockRejectedValue(timeout);
    await expect(p2p.readRecordPage(STATION_SN, page, () => read.mock.calls.length < 2)).rejects.toBe(timeout);
    expect(read).toHaveBeenCalledTimes(2);
    expect(session.close).not.toHaveBeenCalled();
  });

  it("does not interrupt a station download, live source or talkback", async () => {
    const { p2p, session, read } = await connected();
    const internals = p2p as unknown as {
      recordingDownloads: Map<string, unknown>;
      liveSources: Map<string, unknown>;
      talkbacks: Map<string, unknown>;
    };
    read.mockRejectedValue(timeout);
    for (const map of [internals.recordingDownloads, internals.liveSources, internals.talkbacks]) {
      map.set(map === internals.recordingDownloads ? STATION_SN : `${STATION_SN}:0`, {
        state: "running",
        consumerCount: 1,
      });
      await expect(p2p.readRecordPage(STATION_SN, page, idle)).rejects.toBe(timeout);
      map.clear();
    }
    expect(session.close).not.toHaveBeenCalled();
  });

  it("does not close a replacement session or recover a cancelled read", async () => {
    const { p2p, session, read } = await connected();
    const control = new AbortController();
    read.mockImplementationOnce(async () => {
      control.abort();
      throw timeout;
    });
    await expect(p2p.readRecordPage(STATION_SN, { ...page, signal: control.signal }, idle)).rejects.toBe(timeout);
    expect(session.close).not.toHaveBeenCalled();
    read.mockImplementationOnce(async () => {
      await p2p.closeAll();
      await p2p.ensureStation(STATION_SN);
      throw timeout;
    });
    await expect(p2p.readRecordPage(STATION_SN, page, idle)).rejects.toBe(timeout);
    expect(p2p.getSessions().get(STATION_SN)!.close).not.toHaveBeenCalled();
  });
});
