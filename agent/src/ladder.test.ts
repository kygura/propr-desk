import { describe, expect, test } from "bun:test";
import type { Order } from "../../client/src/index";
import { avgPrice, dedupeStale, deeperRungs, findLadders, ladderLine, ladderShape, ladderView, splitLadder, wakeBrackets, withLadderMates } from "./ladder";
import { findBrackets } from "./upkeep";
import { missedFills, levelsOf, type WakeCtx } from "./wake";

const NQ = "xyz:XYZ100";
const short = (o: Partial<Parameters<typeof ladderShape>[0]> = {}) => ladderShape({ asset: NQ, side: "short", from: 27350, to: 27530, rungs: 3, distribution: "deeper", ...o });

describe("rung prices and weights", () => {
  test("a short's nearest rung is the lowest, deeper weighs the better (higher) end more, and the average is size-weighted", () => {
    const s = short();
    expect(s.px).toEqual([27350, 27440, 27530]);
    expect(s.w).toEqual([1, 2, 3]);
    expect(s.avg).toBe((27350 + 2 * 27440 + 3 * 27530) / 6);
  });
  test("a long's nearest rung is the highest, whichever end the zone is given from", () => {
    const a = short({ side: "long", from: 6900, to: 6960, rungs: 4 }), b = short({ side: "long", from: 6960, to: 6900, rungs: 4 });
    expect(a.px).toEqual([6960, 6940, 6920, 6900]);
    expect(b).toEqual(a);
  });
  test("equal weighs every rung alike", () => {
    const s = short({ distribution: "equal", rungs: 5 });
    expect(s.px).toEqual([27350, 27395, 27440, 27485, 27530]);
    expect(s.w).toEqual([1, 1, 1, 1, 1]);
    expect(s.avg).toBe(27440);
  });
  test("prices are rounded to the market's tick (5 significant figures, 6 - szDecimals decimals); a zone too narrow for its rungs is refused", () => {
    expect(ladderShape({ asset: "xyz:SP500", side: "short", from: 7400, to: 7401, rungs: 3, distribution: "equal" }).px).toEqual([7400, 7400.5, 7401]);
    expect(ladderShape({ asset: "xyz:BRENTOIL", side: "long", from: 64.1, to: 63.7, rungs: 3, distribution: "equal" }).px).toEqual([64.1, 63.9, 63.7]);
    expect(() => ladderShape({ asset: "xyz:SP500", side: "short", from: 7400, to: 7400.1, rungs: 3, distribution: "equal" })).toThrow("too narrow for 3 rungs");
    expect(() => short({ from: 27400, to: 27400 })).toThrow("too narrow");
  });
  test("2 to 5 rungs", () => {
    expect(() => short({ rungs: 1 })).toThrow("2 to 5 rungs");
    expect(() => short({ rungs: 6 })).toThrow("2 to 5 rungs");
  });
});

describe("splitting the total", () => {
  test("deeper 1:2:3 and equal, summing to the total exactly", () => {
    expect(splitLadder(short(), 0.6, 4)).toEqual([{ px: 27350, qty: 0.1 }, { px: 27440, qty: 0.2 }, { px: 27530, qty: 0.3 }]);
    expect(splitLadder(short({ distribution: "equal" }), 0.3, 4).map((r) => r.qty)).toEqual([0.1, 0.1, 0.1]);
  });
  test("whole size ticks by largest remainder: a leftover tick goes to the deeper rung on a tie", () => {
    const q = splitLadder(short({ distribution: "equal" }), 1, 3).map((r) => r.qty);
    expect(q).toEqual([0.333, 0.333, 0.334]);
    expect(Math.round(q.reduce((a, b) => a + b, 0) * 1000)).toBe(1000);
  });
  test("a rung that rounds to zero is dropped, the rest keep the whole total", () => {
    const r = splitLadder(short({ rungs: 5, from: 27350, to: 27550 }), 0.0004, 4);
    // 4 ticks over weights 1..5: the nearest rung gets none
    expect(r).toHaveLength(4);
    expect(r[0]!.px).toBe(27400);
    expect(Math.round(r.reduce((a, x) => a + x.qty, 0) * 1e4)).toBe(4);
    expect(splitLadder(short({ rungs: 5 }), 0.0001, 4)).toHaveLength(1); // one tick: one rung, which the tool refuses
  });
  test("the average of the rungs as placed", () => {
    expect(avgPrice([{ px: 100, qty: 1 }, { px: 110, qty: 3 }])).toBe(107.5);
  });
});

// a resting ladder as Propr shows it: each rung an entry plus a stop and a take-profit leg of its own group (a short's legs come back labelled "long")
const rung = (i: number, price: number, qty: number, o: { asset?: string; side?: "short" | "long"; stop?: number; tp?: number } = {}): Order[] => {
  const asset = o.asset ?? NQ, sell = (o.side ?? "short") === "short", g = `g${i}`;
  const leg = (id: string, type: string, trig: number) => ({ orderId: `${id}${i}`, asset, type, side: sell ? "buy" : "sell", positionSide: sell ? "long" : "short", status: "open", quantity: String(qty), triggerPrice: String(trig), reduceOnly: true, orderGroupId: g }) as Order;
  return [{ orderId: `e${i}`, asset, type: "limit", side: sell ? "sell" : "buy", positionSide: o.side ?? "short", status: "open", quantity: String(qty), price: String(price), reduceOnly: false, orderGroupId: g } as Order, leg("s", "stop_market", o.stop ?? 27600), leg("t", "take_profit_market", o.tp ?? 26900)];
};
const book = () => [...rung(3, 27530, 0.3), ...rung(1, 27350, 0.1), ...rung(2, 27440, 0.2)]; // out of order on purpose
const single = () => rung(9, 27480, 0.5, { stop: 27650, tp: 26800 });

describe("a ladder is what the book shows of one", () => {
  test("2+ resting brackets of one asset and side with the same stop and take profit, nearest rung first; a lone bracket or other stops are not", () => {
    const l = findLadders(findBrackets([...book(), ...single()]));
    expect(l).toHaveLength(1);
    expect(l[0]!.rungs.map((r) => r.price)).toEqual([27350, 27440, 27530]);
    expect(findLadders(findBrackets(single()))).toEqual([]);
    expect(findLadders(findBrackets([...rung(1, 27350, 1), ...rung(2, 27440, 1, { stop: 27610 })]))).toEqual([]);
    expect(findLadders(findBrackets(book())).length).toBe(1);
  });
  test("it survives a relever (new order ids, same prices, stop and take profit) and a partial fill of one rung leaves the others a ladder", () => {
    const re = book().map((o) => ({ ...o, orderId: `n${o.orderId}`, orderGroupId: `n${o.orderGroupId}` }));
    expect(findLadders(findBrackets(re))[0]!.rungs).toHaveLength(3);
    expect(findLadders(findBrackets(book().filter((o) => o.orderId !== "e1" && o.orderId !== "s1" && o.orderId !== "t1")))[0]!.rungs.map((r) => r.price)).toEqual([27440, 27530]);
  });
  test("state view: one LADDER line instead of nine orders, the other orders untouched", () => {
    const { rest, ladders } = ladderView([...book(), ...single()]);
    expect(rest.map((o) => o.orderId)).toEqual(["e9", "s9", "t9"]);
    const none = ladderLine(ladders[0]!, []);
    expect(none).toBe("LADDER xyz:XYZ100 short zone 27350-27530: 3 rungs resting [27350 x0.1 id=e1, 27440 x0.2 id=e2, 27530 x0.3 id=e3] avg 27470 SL 27600 TP 26900; nothing filled yet; cancel_order ladder=true on any rung id cancels them all");
    const some = ladderLine({ ...ladders[0]!, rungs: ladders[0]!.rungs.slice(1) }, [{ asset: NQ, positionSide: "short", quantity: "0.1", entryPrice: "27350" }], () => "NASDAQ", (id) => id.slice(-1));
    expect(some).toContain("LADDER NASDAQ short zone 27440-27530: 2 rungs resting [27440 x0.2 id=2, 27530 x0.3 id=3]");
    expect(some).toContain("position so far 0.1 @ 27350");
  });
  test("replaces / cancel by one rung takes its mates; a bracket in no ladder stands alone", () => {
    const all = findBrackets([...book(), ...single()]);
    expect(withLadderMates(all, all.filter((b) => b.price === 27440)).map((b) => b.entryId).sort()).toEqual(["e1", "e2", "e3"]);
    expect(withLadderMates(all, all.filter((b) => b.price === 27480)).map((b) => b.entryId)).toEqual(["e9"]);
  });
});

describe("a ladder wakes once, not once per rung", () => {
  const ctx = (brackets: WakeCtx["brackets"]): WakeCtx => ({ atr: { [NQ]: 20 }, quiet: new Set(), armed: new Set(), missed: new Map(), brackets });
  const at = (px: number) => ({ [NQ]: px });
  test("missed fill: three short rungs above a falling price are one 'missed fill', keyed by the ladder; once per hour", () => {
    const orders = [...book(), ...single()];
    const per = findBrackets(orders).filter((b) => b.entryId !== "e9");
    expect(missedFills(ctx(per.map((b) => ({ orderId: b.entryId, asset: b.asset, side: b.side, price: b.price }))), at(27300), at(27200), 0)).toHaveLength(3); // what it was
    const c = ctx(wakeBrackets(per));
    const w = missedFills(c, at(27300), at(27200), 0);
    expect(w).toEqual(["missed fill: NASDAQ short limit 27350 now 7.5 ATR away, thesis moving without us"]); // the nearest rung
    expect(missedFills(c, at(27300), at(27190), 30 * 60_000)).toEqual([]);
    expect(wakeBrackets(findBrackets(single()))).toEqual([{ orderId: "e9", asset: NQ, side: "short", price: 27480 }]);
  });
  test("approach levels: only the nearest rung's price (and one stop, one take profit) is a level", () => {
    const px = levelsOf([...book(), ...single()]).filter((l) => l.kind === "order").map((l) => l.px).sort();
    expect(px).toEqual([26800, 26900, 27350, 27480]); // tp 26900 once, entries 27350 (not 27440 / 27530), the single's 27480 and its tp
    expect(levelsOf([...book()]).filter((l) => l.kind === "stop").map((l) => l.px)).toEqual([27600]);
    expect(deeperRungs(book())).toEqual(new Set(["e2", "s2", "t2", "e3", "s3", "t3"]));
  });
  test("stale entries: one line per ladder, saying what cancels them all", () => {
    const stale = [3, 1, 2, 9].map((i) => ({ orderId: `e${i}`, asset: NQ, text: `STALE ENTRY e${i}` }));
    const out = dedupeStale(stale, [...book(), ...single()]);
    expect(out.map((s) => s.orderId)).toEqual(["e3", "e9"]);
    expect(out[0]!.text).toContain("one of 3 rungs of a ladder: cancel_order ladder=true");
    expect(out[1]!.text).toBe("STALE ENTRY e9");
  });
});

describe("only entries placed together are one ladder", () => {
  const at = (orders: Order[], t: number) => orders.map((o) => ({ ...o, createdAt: new Date(t).toISOString() }));
  const T = Date.UTC(2026, 11, 3, 12);
  test("same stop and take profit but created minutes apart are separate trades; seconds apart (one call, or a relever) are a ladder", () => {
    const apart = [...at(rung(1, 27350, 1), T), ...at(rung(2, 27440, 1), T + 20 * 60_000)];
    expect(findLadders(findBrackets(apart))).toEqual([]);
    expect(deeperRungs(apart).size).toBe(0); // nothing is hidden from the wakes
    expect(withLadderMates(findBrackets(apart), findBrackets(apart).slice(0, 1))).toHaveLength(1);
    const together = [...at(rung(1, 27350, 1), T), ...at(rung(2, 27440, 1), T + 4_000), ...at(rung(3, 27530, 1), T + 9_000)];
    expect(findLadders(findBrackets(together))[0]!.rungs).toHaveLength(3);
    const two = [...together, ...at(rung(5, 27400, 1), T + 3 * 3_600_000)]; // a later entry with the same signature is not one of them
    expect(findLadders(findBrackets(two))[0]!.rungs.map((r) => r.entryId)).toEqual(["e1", "e2", "e3"]);
  });
});
