import { describe, expect, test } from "bun:test";
import type { Order } from "../../client/src/index";
import { planReclaim } from "./reclaim";

const GOLD = "xyz:GOLD", CL = "xyz:CL", NQ = "xyz:XYZ100", SP = "xyz:SP500";
const MIDS: Record<string, number> = { [GOLD]: 4000, [CL]: 60, [NQ]: 27000, [SP]: 7000 };
const LEV: Record<string, number> = { [GOLD]: 20, [CL]: 10, [NQ]: 40, [SP]: 40 };
let n = 0;
/** One resting bracket (entry, stop, take profit) as the desk shows it; `at` is when it was created. */
function bracket(id: string, asset: string, side: "long" | "short", qty: number, price: number, o: { stop?: number; tp?: number; at?: number; status?: string } = {}): Order[] {
  const group = `g-${id}-${n++}`, open = side === "long" ? "buy" : "sell", close = side === "long" ? "sell" : "buy", at = new Date(o.at ?? 0).toISOString();
  const stop = o.stop ?? (side === "long" ? price * 0.98 : price * 1.02), tp = o.tp ?? (side === "long" ? price * 1.05 : price * 0.95);
  return [
    { orderId: id, type: "limit", side: open, positionSide: side, status: o.status ?? "open", asset, quantity: String(qty), price: String(price), reduceOnly: false, orderGroupId: group, createdAt: at },
    { orderId: `${id}-sl`, type: "stop_market", side: close, positionSide: side, status: "open", asset, quantity: String(qty), triggerPrice: String(stop), reduceOnly: true, orderGroupId: group, createdAt: at },
    { orderId: `${id}-tp`, type: "take_profit_market", side: close, positionSide: side, status: "open", asset, quantity: String(qty), triggerPrice: String(tp), reduceOnly: true, orderGroupId: group, createdAt: at },
  ];
}
const plan = (orders: Order[], rungs: Record<string, number>, o: Partial<Parameters<typeof planReclaim>[0]> = {}) =>
  planReclaim({ needMargin: 1, rung: 3, orders, mids: MIDS, leverageOf: (a) => LEV[a] ?? null, rungOf: (id) => rungs[id] ?? null, maxEntryDistancePct: 0.6, ...o });
const ids = (r: ReturnType<typeof plan>) => r.groups.map((g) => g.orderIds.join("+"));

describe("planReclaim eligibility", () => {
  const near = (id: string, asset = GOLD, side: "long" | "short" = "short") => bracket(id, asset, side, 1, MIDS[asset]! * (side === "short" ? 1.002 : 0.998)); // 0.2% from the mid: not stale

  test("a lower rung is taken, an equal or higher rung near the price is protected", () => {
    const orders = [...near("low", GOLD), ...near("same", CL, "long"), ...near("high", NQ, "long")];
    const r = plan(orders, { low: 2, same: 3, high: 4 });
    expect(ids(r)).toEqual(["low"]);
    expect(r.groups[0]!.rung).toBe(2);
  });

  test("an entry with no recorded rung is the lowest and is taken", () => {
    const r = plan(near("old"), {});
    expect(ids(r)).toEqual(["old"]);
    expect(r.groups[0]!.rung).toBeNull();
    expect(r.groups[0]!.why).toContain("no rung");
  });

  test("an entry farther than the distance setting is stale when its rung is not higher than the new one", () => {
    const far = bracket("far", GOLD, "short", 1, 4000 * 1.02); // 2% away
    expect(ids(plan(far, { far: 3 }))).toEqual(["far"]); // equal rung
    expect(plan(far, { far: 3 }).groups[0]!.why).toContain("over 0.6%");
    expect(ids(plan(far, { far: 2 }))).toEqual(["far"]);
    expect(ids(plan(far, {}))).toEqual(["far"]); // no rung recorded
    expect(plan(far, { far: 5 }).groups).toEqual([]); // a higher rung is never cancelled for distance
    expect(plan(far, { far: 3 }, { maxEntryDistancePct: undefined }).groups).toEqual([]); // no distance rule, a protected rung
  });

  test("a resting R3 index ladder 0.93% from the price is not cancelled to fund an R2 gold long", () => {
    const ndx = [...bracket("n1", NQ, "short", 0.2, 27000 * 1.0093, { stop: 27500, tp: 26500 }), ...bracket("n2", NQ, "short", 0.3, 27000 * 1.0103, { stop: 27500, tp: 26500 })];
    const r = plan(ndx, { n1: 3, n2: 3 }, { rung: 2, newAsset: GOLD, needMargin: 100 });
    expect(r.groups).toEqual([]);
    expect(plan(ndx, { n1: 3, n2: 3 }, { rung: 2 }).groups).toEqual([]); // the rung alone protects it, with no asset given
  });

  test("a resting index entry is never cancelled for a non-index entry, and is for an index one", () => {
    const sp = bracket("sp", SP, "long", 1, 7000 * 0.999);
    const lowRung = { sp: 1 };
    expect(plan(sp, lowRung, { newAsset: GOLD }).groups).toEqual([]);
    expect(plan(sp, {}, { newAsset: CL }).groups).toEqual([]); // not even with no recorded rung
    expect(ids(plan(sp, lowRung, { newAsset: NQ }))).toEqual(["sp"]);
    expect(ids(plan(sp, lowRung, { newAsset: SP }))).toEqual(["sp"]);
    expect(ids(plan(sp, lowRung))).toEqual(["sp"]); // no new asset given: no index rule
    const gold = bracket("g", GOLD, "short", 1, 4000 * 1.001);
    expect(ids(plan(gold, { g: 1 }, { newAsset: SP }))).toEqual(["g"]); // a non-index entry is still fair game
  });

  test("the new entry's own asset and side are left to the replaces path; the other side of that asset is fair game", () => {
    const orders = [...near("same", GOLD, "short"), ...near("opposite", GOLD, "long")];
    expect(ids(plan(orders, {}, { exclude: { asset: GOLD, side: "short" } }))).toEqual(["opposite"]);
  });

  test("only resting entry brackets are candidates: not a stop or take profit leg, a reduce-only order, or a part-filled entry", () => {
    const legsOnly = near("e", GOLD).filter((o) => o.reduceOnly === true);
    const reduce: Order = { orderId: "r", type: "limit", side: "sell", positionSide: "long", status: "open", asset: CL, quantity: "1", price: "61", reduceOnly: true, orderGroupId: "gr" };
    const part = bracket("p", NQ, "long", 1, 26950, { status: "partially_filled" });
    expect(plan([...legsOnly, reduce, ...part], {}).groups).toEqual([]);
  });

  test("an asset whose leverage is unknown is left alone", () => {
    expect(plan(near("x", GOLD), {}, { leverageOf: () => null }).groups).toEqual([]);
  });

  test("nothing is needed, nothing is taken", () => {
    expect(plan(near("x", GOLD), {}, { needMargin: 0 })).toEqual({ groups: [], freed: 0 });
  });
});

describe("planReclaim ladders and order", () => {
  test("a ladder's unfilled rungs are one group (its highest rung decides), margin is its notional over the asset's leverage", () => {
    const ladder = [...bracket("l1", NQ, "short", 0.2, 27050, { stop: 27300, tp: 26500, at: 1000 }), ...bracket("l2", NQ, "short", 0.3, 27100, { stop: 27300, tp: 26500, at: 2000 }), ...bracket("l3", NQ, "short", 0.5, 27150, { stop: 27300, tp: 26500, at: 3000 })];
    const r = plan(ladder, { l1: 2, l2: 2, l3: 2 });
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0]!.orderIds.sort()).toEqual(["l1", "l2", "l3"]);
    expect(r.groups[0]!.margin).toBeCloseTo((0.2 * 27050 + 0.3 * 27100 + 0.5 * 27150) / 40, 6);
    expect(r.groups[0]!.distPct).toBeCloseTo((50 / 27000) * 100, 6); // measured from the nearest rung
    expect(plan(ladder, { l1: 2, l2: 4, l3: 2 }).groups).toEqual([]); // one rung at R4 protects the whole ladder
  });

  test("a ladder with a part-filled rung is already in play and is left alone", () => {
    const ladder = [...bracket("l1", NQ, "short", 0.2, 27050, { stop: 27300, tp: 26500, at: 1000 }), ...bracket("l2", NQ, "short", 0.3, 27100, { stop: 27300, tp: 26500, at: 2000 }), ...bracket("l3", NQ, "short", 0.5, 27150, { stop: 27300, tp: 26500, at: 3000, status: "partially_filled" })];
    expect(plan(ladder, {}).groups).toEqual([]);
  });

  test("order: no rung, then the lowest rung, then the farthest from the mid", () => {
    const orders = [
      ...bracket("r2near", GOLD, "short", 1, 4000 * 1.001), ...bracket("r1near", CL, "long", 1, 60 * 0.999), ...bracket("none", SP, "long", 1, 7000 * 0.999),
      ...bracket("r1far", NQ, "long", 1, 27000 * 0.98), // stale, rung 1, farthest
    ];
    const r = plan(orders, { r2near: 2, r1near: 1, r1far: 1 }, { needMargin: 1e9 });
    expect(ids(r)).toEqual(["none", "r1far", "r1near", "r2near"]);
  });

  test("it takes groups until the need is freed, and all the eligible ones when that is not enough", () => {
    const orders = [...bracket("a", GOLD, "short", 1, 4000 * 1.001), ...bracket("b", CL, "long", 100, 60 * 0.999), ...bracket("c", SP, "long", 1, 7000 * 0.999)]; // margin ~200, ~600, ~175
    const rungs = { a: 1, b: 2, c: 2 };
    const one = plan(orders, rungs, { needMargin: 150 });
    expect(ids(one)).toEqual(["a"]);
    expect(one.freed).toBeCloseTo(4004 / 20, 6);
    expect(one.freed).toBeGreaterThanOrEqual(150);
    const two = plan(orders, rungs, { needMargin: 300 });
    expect(ids(two)).toHaveLength(2);
    expect(two.freed).toBeGreaterThanOrEqual(300);
    const all = plan(orders, rungs, { needMargin: 1e9 });
    expect(ids(all)).toHaveLength(3);
    expect(all.freed).toBeLessThan(1e9);
  });
});
