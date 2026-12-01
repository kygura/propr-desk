import { afterEach, describe, expect, test } from "bun:test";
import { positionAlert } from "./notify";
import { approaching, missedFills, unarm, classifyWake, fetchDesk, fetchMids, wakeReason, type Snap, type WakeCfg, type WakeCtx } from "./wake";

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
      levels: [{ asset: "xyz:SP500", px: 7424.9, kind: "order" }, { asset: "xyz:SP500", px: 7506.5, kind: "order" }],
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

describe("ATR-normalized moves and level approaches", () => {
  const acfg: WakeCfg = { ...cfg, moveAtr: 1, approachAtr: 0.5 };
  const ctx = (o: Partial<WakeCtx> = {}): WakeCtx => ({ atr: { "xyz:SP500": 10 }, quiet: new Set(), armed: new Set(), ...o });

  test("a move of one 1h ATR wakes with the ATR multiple; a smaller one does not, whatever the percent", () => {
    expect(wakeReason(acfg, last, snap(T0 + min(20), 7010), [], ctx())).toBe("SP500 +0.14% (1.0 ATR) in 20m");
    expect(wakeReason(acfg, last, snap(T0 + min(20), 7009), [], ctx())).toBeNull();
    expect(wakeReason(acfg, last, snap(T0 + min(20), 7000 * 0.995), [], ctx({ atr: { "xyz:SP500": 100 } }))).toBeNull(); // -0.5% but only 0.35 ATR
    expect(classifyWake("SP500 +0.14% (1.0 ATR) in 20m")).toEqual([{ kind: "move", pct: 0.14, label: "SP500", text: "SP500 +0.14% (1.0 ATR) in 20m" }]);
  });
  test("quiet doubles the threshold; without an ATR movePct is the fallback (also doubled in quiet)", () => {
    const q = ctx({ quiet: new Set(["xyz:SP500"]) });
    expect(wakeReason(acfg, last, snap(T0 + min(20), 7010), [], q)).toBeNull();
    expect(wakeReason(acfg, last, snap(T0 + min(20), 7020), [], q)).toBe("SP500 +0.29% (2.0 ATR) in 20m");
    expect(wakeReason(acfg, last, snap(T0 + min(7), 7000 * 1.004), [], ctx({ atr: {} }))).toBe("SP500 +0.40% in 7m");
    expect(wakeReason(acfg, last, snap(T0 + min(7), 7000 * 1.004), [], ctx({ atr: {}, quiet: new Set(["xyz:SP500"]) }))).toBeNull();
  });
  test("approach: within 0.5 ATR and nearer than before, once per approach, re-armed beyond 1 ATR", () => {
    const lv = [{ asset: "xyz:SP500", px: 7025, kind: "thesis" as const }];
    const c = ctx(), from = snap(T0, 7012); // 1.3 ATR from the level
    expect(wakeReason(acfg, from, snap(T0 + min(5), 7019), lv, c)).toBeNull(); // 0.6 ATR away
    expect(wakeReason(acfg, from, snap(T0 + min(5), 7021), lv, c)).toBe("SP500 7021 approaching thesis level 7025 (0.4 ATR)");
    expect(wakeReason(acfg, snap(T0 + min(5), 7021), snap(T0 + min(10), 7023), lv, c)).toBeNull(); // already announced
    expect(c.armed.size).toBe(1);
    expect(approaching(lv, { "xyz:SP500": 7021 }, { "xyz:SP500": 7040 }, c, 0.5)).toEqual([]); // 1.5 ATR away: re-armed
    expect(c.armed.size).toBe(0);
    expect(approaching(lv, { "xyz:SP500": 7040 }, { "xyz:SP500": 7022 }, c, 0.5)).toHaveLength(1);
    expect(approaching(lv, { "xyz:SP500": 7022 }, { "xyz:SP500": 7021 }, ctx(), 0.5)).toEqual([]); // moving away is not an approach
    expect(approaching(lv, { "xyz:SP500": 7025 }, { "xyz:SP500": 7028 }, ctx(), 0.5)).toEqual([]);
  });
  test("thesis levels never wake on the order-level percent rule; order and stop levels do, and are named", () => {
    const near = snap(T0, 7010);
    expect(wakeReason(cfg, near, snap(T0 + min(5), 7027), [{ asset: "xyz:SP500", px: 7030, kind: "thesis" }])).toBeNull();
    expect(wakeReason(cfg, near, snap(T0 + min(5), 7029), [{ asset: "xyz:SP500", px: 7030, kind: "stop" }])).toBe("SP500 7029 within 0.15% of order level 7030");
    expect(classifyWake("SP500 7021 approaching stop level 7025 (0.4 ATR)")).toMatchObject([{ kind: "approach", label: "SP500", level: "stop" }]);
  });
});

describe("approach delivery", () => {
  test("a quiet market is neither announced nor armed", () => {
    const c: WakeCtx = { atr: { "xyz:SP500": 10 }, quiet: new Set(["xyz:SP500"]), armed: new Set() };
    expect(approaching([{ asset: "xyz:SP500", px: 7025, kind: "order" }], { "xyz:SP500": 7012 }, { "xyz:SP500": 7021 }, c, 0.5)).toEqual([]);
    expect(c.armed.size).toBe(0);
  });
  test("unarm forgets the levels of a wake that reached no model, so the next poll announces them again", () => {
    const lv = [{ asset: "xyz:SP500", px: 7025, kind: "thesis" as const }, { asset: "xyz:XYZ100", px: 27480.5, kind: "order" as const }];
    const c: WakeCtx = { atr: { "xyz:SP500": 10, "xyz:XYZ100": 100 }, quiet: new Set(), armed: new Set() };
    const wake = approaching(lv, { "xyz:SP500": 7012, "xyz:XYZ100": 27400 }, { "xyz:SP500": 7021, "xyz:XYZ100": 27450 }, c, 0.5).join(" | ");
    expect(c.armed.size).toBe(2);
    unarm(wake, c.armed);
    expect(c.armed.size).toBe(0);
    expect(approaching(lv, { "xyz:SP500": 7012, "xyz:XYZ100": 27400 }, { "xyz:SP500": 7021, "xyz:XYZ100": 27450 }, c, 0.5)).toHaveLength(2);
  });
});

describe("missed fill: the thesis moves away from a resting entry", () => {
  const ctx = (o: Partial<WakeCtx> = {}): WakeCtx => ({ atr: { "xyz:SP500": 10 }, quiet: new Set(), armed: new Set(), missed: new Map(), brackets: [{ orderId: "e1", asset: "xyz:SP500", side: "short", price: 7100 }], ...o });
  const at = (sp: number) => ({ "xyz:SP500": sp });
  test("a short entry above a price that fell 1 ATR since the review wakes once; not for less, not against the order's side", () => {
    const c = ctx();
    expect(missedFills(c, at(7050), at(7041), 1000)).toEqual([]); // 0.9 ATR
    expect(missedFills(c, at(7050), at(7040), 1000)).toEqual(["missed fill: SP500 short limit 7100 now 6.0 ATR away, thesis moving without us"]);
    expect(missedFills(ctx({ brackets: [{ orderId: "e2", asset: "xyz:SP500", side: "long", price: 7100 }] }), at(7050), at(7040), 1000)).toEqual([]); // a long entry above the price is not "behind" the thesis side move
    expect(missedFills(ctx({ brackets: [{ orderId: "e3", asset: "xyz:SP500", side: "short", price: 7030 }] }), at(7050), at(7040), 1000)).toEqual([]); // price already through the short's limit: it would have filled
  });
  test("a long entry below a rising price", () => {
    const c = ctx({ brackets: [{ orderId: "e4", asset: "xyz:SP500", side: "long", price: 6990 }] });
    expect(missedFills(c, at(7020), at(7030), 1000)).toEqual(["missed fill: SP500 long limit 6990 now 4.0 ATR away, thesis moving without us"]);
  });
  test("once per order per 60 minutes", () => {
    const c = ctx();
    expect(missedFills(c, at(7050), at(7040), 0)).toHaveLength(1);
    expect(missedFills(c, at(7050), at(7030), 59 * 60_000)).toEqual([]);
    expect(missedFills(c, at(7050), at(7030), 61 * 60_000)).toHaveLength(1);
  });
  test("just after a session / event open half an ATR is enough", () => {
    expect(missedFills(ctx({ justOpened: new Set(["xyz:SP500"]) }), at(7050), at(7045), 1000)).toHaveLength(1);
    expect(missedFills(ctx(), at(7050), at(7045), 1000)).toEqual([]);
  });
  test("through wakeReason: a hard 'missed' wake the classifier and the triggers understand", () => {
    const w = wakeReason({ ...cfg, moveAtr: 5 }, snap(T0, 7050), snap(T0 + min(10), 7040), [], ctx())!;
    expect(w).toContain("missed fill: SP500 short limit 7100");
    expect(classifyWake(w)[0]!.kind).toBe("missed");
  });
});

describe("thesis-level approaches are quieter", () => {
  const lvl = (px: number, kind: "thesis" | "order") => ({ asset: "xyz:SP500", px, kind });
  const ctx = (win: () => string, o: Partial<WakeCtx> = {}): WakeCtx => ({ atr: { "xyz:SP500": 10 }, quiet: new Set(), armed: new Set(), thesisSeen: new Map(), sessionOf: win, ...o });
  const toward = (c: WakeCtx, lv: ReturnType<typeof lvl>[], from = 7012, to = 7021) => approaching(lv, { "xyz:SP500": from }, { "xyz:SP500": to }, c, 0.5);
  test("a thesis level with our own order or stop within 0.3 ATR is covered by that order's own approach", () => {
    const c = ctx(() => "us-open|1");
    expect(toward(c, [lvl(7025, "thesis"), lvl(7024, "order")])).toHaveLength(1); // only the order's
    expect(toward(ctx(() => "us-open|1"), [lvl(7025, "thesis"), lvl(7029, "order")], 7012, 7027)).toHaveLength(2); // 0.4 ATR apart: both
    expect(toward(ctx(() => "us-open|1"), [lvl(7025, "thesis"), lvl(7025, "order")])[0]).toContain("approaching order level");
  });
  test("a thesis level wakes once per session window per asset, even after price left and came back; a new window wakes again", () => {
    let win = "us-open|1";
    const c = ctx(() => win), lv = [lvl(7025, "thesis")];
    expect(toward(c, lv)).toHaveLength(1);
    expect(toward(c, lv, 7040, 7050)).toEqual([]); // 2.5 ATR away: re-armed
    expect(toward(c, lv)).toEqual([]); // back again, same window: quiet
    win = "us-close|2";
    expect(toward(c, lv)).toHaveLength(1);
  });
  test("an order level is not deduped by window, and unarm lets a dropped thesis wake come again", () => {
    const c = ctx(() => "w");
    expect(toward(c, [lvl(7025, "order")])).toHaveLength(1);
    const lv = [lvl(7060, "thesis")];
    const wake = toward(c, lv, 7050, 7056).join(" | ");
    expect(wake).toContain("thesis level 7060");
    unarm(wake, c.armed, c.thesisSeen);
    expect(toward(c, lv, 7050, 7056)).toHaveLength(1);
  });
});

describe("a position that closes while entries of its side still rest", () => {
  const ctx = (brackets: WakeCtx["brackets"]): WakeCtx => ({ atr: {}, quiet: new Set(), armed: new Set(), brackets });
  const key = { "xyz:SP500 short": "1" };
  test("the wake says so (a ladder's other rungs keep resting and could re-enter), and still classifies and alerts as a close", () => {
    const w = wakeReason(cfg, snap(T0, 7000, 27000, key), snap(T0 + min(10), 7000, 27000, {}), [], ctx([{ orderId: "L", asset: "xyz:SP500", side: "short", price: 7100 }]))!;
    expect(w).toBe("position closed: xyz:SP500 short 1 -> - (entries of that side still REST, maybe a ladder's other rungs: cancel_order ladder=true, or keep them if the thesis stands)");
    expect(classifyWake(w)[0]!.kind).toBe("position-open-close");
    expect(positionAlert(w, {}, [], {})?.title).toBe("SP500 short closed");
  });
  test("nothing resting, another side or another asset: the plain wake", () => {
    for (const b of [[], [{ orderId: "L", asset: "xyz:SP500", side: "long" as const, price: 6900 }], [{ orderId: "L", asset: "xyz:XYZ100", side: "short" as const, price: 27500 }]])
      expect(wakeReason(cfg, snap(T0, 7000, 27000, key), snap(T0 + min(10), 7000, 27000, {}), [], ctx(b))).toBe("position closed: xyz:SP500 short 1 -> -");
  });
});
