import { afterEach, describe, expect, test } from "bun:test";
import { classifyWake, fetchDesk, fetchMids, wakeReason, type Snap, type WakeCfg } from "./wake";

const cfg: WakeCfg = { movePct: 0.35, nearPct: 0.15, minGapSec: 180, tickSec: 1800 };
const T0 = 1_000_000_000_000;
const min = (n: number) => n * 60_000;
const snap = (at: number, sp = 7000, nd = 27000, positions: Snap["positions"] = {}): Snap => ({ at, mids: { "xyz:SP500": sp, "xyz:XYZ100": nd }, positions });
const last = snap(T0);

describe("wakeReason", () => {
  test("quiet market before the scheduled tick: no wake", () => {
    expect(wakeReason(cfg, last, snap(T0 + min(10), 7003), [])).toBeNull();
  });
  test("scheduled once TICK_SECONDS elapsed", () => {
    expect(wakeReason(cfg, last, snap(T0 + min(30)), [])).toBe("scheduled");
  });
  test("move threshold on SP500, either direction, with the reason text", () => {
    expect(wakeReason(cfg, last, snap(T0 + min(7), 7000 * (1 - 0.0041)), [])).toBe("SP500 -0.41% in 7m");
    expect(wakeReason(cfg, last, snap(T0 + min(7), 7000 * 1.0034), [])).toBeNull();
    expect(wakeReason(cfg, last, snap(T0 + min(7), 7000, 27000 * 1.004), [])).toBe("NASDAQ +0.40% in 7m");
  });
  test("every market can wake the agent, with its display name", () => {
    const all = (o: Record<string, number>) => ({ at: T0 + min(7), mids: { "xyz:SP500": 7000, "xyz:XYZ100": 27000, "xyz:GOLD": 4000, "xyz:CL": 60, "xyz:BRENTOIL": 64, ...o }, positions: {} });
    const base = { ...all({}), at: T0 };
    expect(wakeReason(cfg, base, all({}), [])).toBeNull();
    expect(wakeReason(cfg, base, all({ "xyz:GOLD": 4000 * 1.01 }), [])).toBe("GOLD +1.00% in 7m");
    expect(wakeReason(cfg, base, all({ "xyz:CL": 60 * 0.98 }), [])).toBe("WTI -2.00% in 7m");
    expect(wakeReason(cfg, base, all({ "xyz:BRENTOIL": 64 * 1.005 }), [])).toBe("BRENT +0.50% in 7m");
    expect(wakeReason(cfg, base, all({ "xyz:GOLD": 4004 }), [{ asset: "xyz:GOLD", px: 4008 }])).toContain("GOLD 4004 within");
  });
  test("price entering the zone around an order price or trigger wakes", () => {
    const levels = [{ asset: "xyz:SP500", px: 7015 }, { asset: "xyz:XYZ100", px: 28000 }];
    expect(wakeReason(cfg, last, snap(T0 + min(5), 7006), levels)).toContain("within 0.15% of order level 7015");
    expect(wakeReason(cfg, last, snap(T0 + min(5), 7004), levels)).toBeNull(); // 0.157% away
  });
  test("price already hovering near the order at the last tick does not re-wake", () => {
    const levels = [{ asset: "xyz:SP500", px: 7005 }];
    expect(wakeReason(cfg, last, snap(T0 + min(5), 7004), levels)).toBeNull();
  });
  test("position opened / closed / changed qty", () => {
    const withPos = (q: string) => snap(T0 + min(5), 7000, 27000, { "xyz:SP500 short": q });
    expect(wakeReason(cfg, last, withPos("66.4"), [])).toBe("position opened: xyz:SP500 short - -> 66.4");
    const had = snap(T0, 7000, 27000, { "xyz:SP500 short": "66.4" });
    expect(wakeReason(cfg, had, withPos("22.1"), [])).toContain("changed");
    expect(wakeReason(cfg, had, snap(T0 + min(5)), [])).toContain("closed");
    expect(wakeReason(cfg, had, withPos("66.4"), [])).toBeNull();
  });
  test("MIN_GAP_SECONDS suppresses every trigger", () => {
    const hot = snap(T0 + 120_000, 6900, 27000, { "xyz:SP500 short": "1" });
    expect(wakeReason(cfg, last, hot, [])).toBeNull();
    expect(wakeReason(cfg, last, { ...hot, at: T0 + 180_000 }, [])).toContain("position opened");
  });
});

describe("pollers (mocked fetch)", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  test("fetchMids posts allMids for dex xyz and parses numbers", async () => {
    let body = "";
    globalThis.fetch = (async (_u: any, init: any) => ((body = init.body), Response.json({ "xyz:SP500": "7350.35", "xyz:XYZ100": "27077.5" }))) as unknown as typeof fetch;
    expect(await fetchMids()).toEqual({ "xyz:SP500": 7350.35, "xyz:XYZ100": 27077.5 });
    expect(JSON.parse(body)).toEqual({ type: "allMids", dex: "xyz" });
  });
  test("fetchDesk keys positions by asset+side and collects order prices and triggers", async () => {
    const desk = { state: async () => ({
      positions: [{ asset: "xyz:SP500", positionSide: "short", quantity: "66.4" }],
      orders: [{ asset: "xyz:SP500", price: "7424.9" }, { asset: "xyz:SP500", triggerPrice: "7506.5" }],
    }) } as any;
    expect(await fetchDesk(desk)).toEqual<any>({
      positions: { "xyz:SP500 short": "66.4" },
      full: [expect.objectContaining({ asset: "xyz:SP500", quantity: "66.4" })],
      orders: [{ asset: "xyz:SP500", price: "7424.9" }, { asset: "xyz:SP500", triggerPrice: "7506.5" }],
      levels: [{ asset: "xyz:SP500", px: 7424.9 }, { asset: "xyz:SP500", px: 7506.5 }],
    });
  });
});

describe("classifyWake: the one place a wake reason is read back", () => {
  const kinds = (w: string) => classifyWake(w).map((x) => x.kind);
  test("each kind the wake loop and the schedule produce", () => {
    expect(kinds("scheduled")).toEqual(["scheduled"]);
    expect(kinds("manual")).toEqual(["manual"]);
    expect(kinds("startup")).toEqual(["startup"]);
    expect(kinds("position opened: xyz:SP500 long - -> 1")).toEqual(["position-open-close"]);
    expect(kinds("position closed: xyz:SP500 long 1 -> -")).toEqual(["position-open-close"]);
    expect(kinds("position changed: xyz:SP500 long 1 -> 2")).toEqual(["position-change"]);
    expect(kinds("SP500 7006 within 0.15% of order level 7015")).toEqual(["level"]);
    expect(kinds("event T-90: NFP (indices) at 2026-12-04T13:30Z")).toEqual(["event"]);
    expect(kinds("session T+10: US cash open (all markets) was due 2026-12-03T14:30Z")).toEqual(["session"]);
    expect(kinds("whatever")).toEqual(["other"]);
  });
  test("a move carries its size and market; moments joined with | are classified one by one", () => {
    expect(classifyWake("NASDAQ -1.10% in 12m")[0]).toMatchObject({ kind: "move", pct: -1.1, label: "NASDAQ" });
    expect(kinds("event T-90: NFP (indices) at x | session T-90: US cash open (all markets) at y")).toEqual(["event", "session"]);
  });
  test("it reads exactly what wakeReason writes", () => {
    const cfg2 = { movePct: 0.35, nearPct: 0.15, minGapSec: 180, tickSec: 1800 };
    const w = wakeReason(cfg2, snap(T0), snap(T0 + min(7), 7000 * 0.99), []);
    expect(classifyWake(w!)[0]).toMatchObject({ kind: "move", label: "SP500" });
    expect(classifyWake(w!)[0]!.pct).toBeCloseTo(-1, 1);
    const pos = wakeReason(cfg2, snap(T0), snap(T0 + min(7), 7000, 27000, { "xyz:SP500 long": "1" }), []);
    expect(kinds(pos!)).toEqual(["position-open-close"]);
  });
});
