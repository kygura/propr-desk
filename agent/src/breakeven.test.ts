import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Order, Position } from "../../client/src/index";
import { BACKOFF_MIN, breakevenError, createBreakevenStore, currentStop, evalBreakevens, planFromOrder, planFromPosition, runBreakevens, type BreakevenMap, type Plan } from "./breakeven";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 3, 12);
const pos = (side: "long" | "short", entry: string, asset = "xyz:SP500", id = `p-${asset}-${side}`): Position => ({ positionId: id, asset, positionSide: side, quantity: "2", entryPrice: entry, unrealizedPnl: "0" });
const stop = (side: "long" | "short", trigger: string, asset = "xyz:SP500", orderId = "s1"): Order => ({ orderId, asset, type: "stop_market", side: side === "long" ? "sell" : "buy", positionSide: side, status: "open", quantity: "2", triggerPrice: trigger, reduceOnly: true });
const entryOrder = (id: string, asset = "xyz:SP500"): Order => ({ orderId: id, asset, type: "limit", side: "buy", positionSide: "long", status: "open", quantity: "2", price: "6990", reduceOnly: false });
const mids = (sp: number) => ({ "xyz:SP500": sp });
const mapOf = (...p: Plan[]): BreakevenMap => Object.fromEntries(p.map((x) => [x.id, x]));
const file = () => join(mkdtempSync(join(tmpdir(), "be-")), "breakeven.json");

const posPlan = (side: "long" | "short", at: number, asset = "xyz:SP500") => planFromPosition(pos(side, "7000", asset), at);
const ev = (map: BreakevenMap, positions: Position[], orders: Order[], sp: number, now = NOW) => evalBreakevens(map, positions, orders, mids(sp), now);

test("a long fires once the mid is at or above its price, a short once at or below", () => {
  const plans = mapOf(posPlan("long", 7050), planFromPosition(pos("short", "27000", "xyz:XYZ100"), 26900));
  const book = [pos("long", "7000"), pos("short", "27000", "xyz:XYZ100")];
  const orders = [stop("long", "6950"), stop("short", "27100", "xyz:XYZ100", "s2")];
  expect(evalBreakevens(plans, book, orders, { "xyz:SP500": 7049.9, "xyz:XYZ100": 26901 }, NOW).due).toEqual([]);
  const r = evalBreakevens(plans, book, orders, { "xyz:SP500": 7050, "xyz:XYZ100": 26900 }, NOW);
  expect(r.due.map((d) => [d.position.asset, d.plan.at])).toEqual([["xyz:SP500", 7050], ["xyz:XYZ100", 26900]]);
  expect(r.next).toEqual({}); // fired plans leave the map
});

test("a plan made with an order waits while the order rests, and binds to the NEW position its fill creates", () => {
  const plan = planFromOrder({ orderId: "e1", asset: "xyz:SP500", side: "long", at: 7050 }, [pos("long", "6800", "xyz:SP500", "old")]);
  expect(plan.before).toEqual(["old"]);
  const waiting = ev(mapOf(plan), [pos("long", "6800", "xyz:SP500", "old")], [entryOrder("e1")], 7100);
  expect(waiting.due).toEqual([]);
  expect(waiting.next[plan.id]).toEqual(plan); // the old position is not this plan's, even though the mid is past 7050
  const filled = ev(mapOf(plan), [pos("long", "6800", "xyz:SP500", "old"), pos("long", "6990", "xyz:SP500", "new")], [stop("long", "6930")], 7060);
  expect(filled.due.map((d) => d.position.positionId)).toEqual(["new"]);
});

test("the plan binds on a partial fill too (the order still rests), and stays bound to that position id", () => {
  const plan = planFromOrder({ orderId: "e1", asset: "xyz:SP500", side: "long", at: 7050 }, []);
  const r = ev(mapOf(plan), [pos("long", "6990", "xyz:SP500", "new")], [entryOrder("e1"), stop("long", "6930")], 7000);
  expect(r.next[plan.id]!.positionId).toBe("new");
});

test("never inherited by asset and side: a cancelled or expired entry order drops its plan, and a later position of the same asset and side is not covered", () => {
  const plan = planFromOrder({ orderId: "e1", asset: "xyz:SP500", side: "long", at: 7050 }, []);
  const gone = ev(mapOf(plan), [], [], 7100);
  expect(gone.next).toEqual({});
  expect(gone.dropped[0]!.why).toContain("entry order is gone");
  // a different position appears on the same asset and side later: the plan is already gone, nothing fires
  expect(ev(gone.next, [pos("long", "7000", "xyz:SP500", "other")], [stop("long", "6950")], 7100).due).toEqual([]);
});

test("a plan on a position is dropped when that position is gone, or when the stop is already at or past the entry", () => {
  const plan = posPlan("long", 7050);
  expect(ev(mapOf(plan), [], [], 7100).dropped[0]!.why).toBe("its position is gone");
  expect(ev(mapOf(plan), [pos("long", "7000")], [stop("long", "7000")], 7100)).toMatchObject({ due: [], next: {}, dropped: [{ why: expect.stringContaining("already at or past the entry") }] });
  expect(ev(mapOf(plan), [pos("long", "7000")], [stop("long", "7020")], 7100).due).toEqual([]); // a stop in profit: nothing to do
  const short = posPlan("short", 6950);
  expect(ev(mapOf(short), [pos("short", "7000")], [stop("short", "6990")], 6900).dropped).toHaveLength(1);
  expect(ev(mapOf(short), [pos("short", "7000")], [stop("short", "7050")], 6900).due).toHaveLength(1);
});

test("the current stop is the tightest closing stop of the asset; other assets and take-profits do not count", () => {
  const p = pos("long", "7000");
  expect(currentStop(p, [stop("long", "6900"), stop("long", "6950", "xyz:SP500", "s2"), stop("long", "100", "xyz:GOLD", "s3")])).toBe(6950);
  expect(currentStop(pos("short", "7000"), [stop("short", "7100"), stop("short", "7050", "xyz:SP500", "s2")])).toBe(7050);
  expect(currentStop(p, [{ ...stop("long", "6950"), type: "take_profit_market" }])).toBeNull();
});

test("validation: on the profit side of the entry, not already crossed", () => {
  expect(breakevenError("long", 7000, 7050)).toBeNull();
  expect(breakevenError("short", 7000, 6950)).toBeNull();
  expect(breakevenError("long", 7000, 6990)).toContain("above the entry");
  expect(breakevenError("short", 7000, 7010)).toContain("below the entry");
  expect(breakevenError("long", 7000, 7050, 7060)).toContain("already crossed");
  expect(breakevenError("short", 7000, 6950, 6940)).toContain("already crossed");
  expect(breakevenError("long", 7000, -1)).toContain("positive");
});

test("the store survives a restart; dropOrder removes the plan of a cancelled entry; a broken file is moved aside, empty, and noted", () => {
  const f = file();
  const a = createBreakevenStore(f);
  a.add(planFromOrder({ orderId: "e1", asset: "xyz:SP500", side: "long", at: 7050 }, []));
  a.add(posPlan("short", 6900));
  expect(Object.keys(createBreakevenStore(f).all())).toEqual(["order:e1", "position:p-xyz:SP500-short"]);
  a.dropOrder("e1");
  expect(Object.keys(createBreakevenStore(f).all())).toEqual(["position:p-xyz:SP500-short"]);
  writeFileSync(f, "{nope");
  const quiet = console.error; console.error = () => {};
  try { expect(createBreakevenStore(f).all()).toEqual({}); } finally { console.error = quiet; }
  expect(readdirSync(join(f, "..")).some((n) => n.startsWith("breakeven.json.corrupt-"))).toBe(true);
});

const deps = (store = createBreakevenStore(null), out: string | (() => string) = "ok", state?: { positions: Position[]; orders: Order[] }) => {
  const moves: any[] = [], lines: string[] = [];
  let fetches = 0;
  return {
    moves, lines, store, fetches: () => fetches,
    d: {
      store, now: () => NOW, journal: (l: string) => void lines.push(l),
      moveStop: async (a: any) => { moves.push(a); return typeof out === "function" ? out() : out; },
      fresh: async () => { fetches++; return state ?? { positions: [pos("long", "7000")], orders: [stop("long", "6950")] }; },
    },
  };
};

test("the wake loop moves a long's stop to its entry once, on FRESH positions, logs it and clears the plan (idempotent)", async () => {
  const t = deps();
  t.store.add(posPlan("long", 7050));
  const cached = { positions: [pos("long", "7000")], orders: [stop("long", "6950")] };
  expect(await runBreakevens(t.d, cached, mids(7040))).toBe(0);
  expect(t.fetches()).toBe(0); // nothing due on the poll: no extra request
  expect(await runBreakevens(t.d, cached, mids(7051))).toBe(1);
  expect(t.fetches()).toBe(1);
  expect(t.moves).toEqual([{ position_id: "p-xyz:SP500-long", asset: "xyz:SP500", position_side: "long", quantity: 2, trigger_price: 7000, reason: "breakeven: price crossed 7050" }]);
  expect(t.lines[0]).toContain("BREAKEVEN xyz:SP500 long: price crossed 7050, stop to entry 7000");
  expect(await runBreakevens(t.d, cached, mids(7100))).toBe(0); // cleared: no second move
  expect(t.moves).toHaveLength(1);
});

test("the same for a short", async () => {
  const t = deps(undefined, "ok", { positions: [pos("short", "60", "xyz:CL")], orders: [stop("short", "62", "xyz:CL")] });
  t.store.add(planFromPosition(pos("short", "60", "xyz:CL"), 58));
  await runBreakevens(t.d, { positions: [pos("short", "60", "xyz:CL")], orders: [stop("short", "62", "xyz:CL")] }, { "xyz:CL": 57.9 });
  expect(t.moves[0]).toMatchObject({ asset: "xyz:CL", position_side: "short", trigger_price: 60 });
  expect(t.store.all()).toEqual({});
});

test("what the fresh fetch says wins: a position closed meanwhile, or a stop already moved, means no move", async () => {
  const gone = deps(undefined, "ok", { positions: [], orders: [] });
  gone.store.add(posPlan("long", 7050));
  await runBreakevens(gone.d, { positions: [pos("long", "7000")], orders: [stop("long", "6950")] }, mids(7060));
  expect(gone.moves).toEqual([]);
  expect(gone.lines[0]).toContain("its position is gone");
  expect(gone.store.all()).toEqual({});
  const done = deps(undefined, "ok", { positions: [pos("long", "7000")], orders: [stop("long", "7005")] });
  done.store.add(posPlan("long", 7050));
  await runBreakevens(done.d, { positions: [pos("long", "7000")], orders: [stop("long", "6950")] }, mids(7060));
  expect(done.moves).toEqual([]);
  expect(done.lines[0]).toContain("already at or past the entry");
});

test("paused keeps the plan; a dry run counts as done", async () => {
  const paused = deps(undefined, "PAUSED: the operator paused the agent");
  paused.store.add(posPlan("long", 7050));
  await runBreakevens(paused.d, { positions: [pos("long", "7000")], orders: [stop("long", "6950")] }, mids(7060));
  expect(Object.keys(paused.store.all())).toHaveLength(1);
  expect(paused.lines).toEqual([]);
  const dry = deps(undefined, "DRY_RUN: not sent.");
  dry.store.add(posPlan("long", 7050));
  await runBreakevens(dry.d, { positions: [pos("long", "7000")], orders: [stop("long", "6950")] }, mids(7060));
  expect(dry.store.all()).toEqual({});
  expect(dry.lines[0]).toContain("dry run, not sent");
});

test("a failed move is journaled and retried after 1, 2, 5, then 10 minutes", async () => {
  expect(BACKOFF_MIN).toEqual([1, 2, 5, 10]);
  const t = deps(undefined, () => { throw new Error("Propr 502"); });
  t.store.add(posPlan("long", 7050));
  const cached = { positions: [pos("long", "7000")], orders: [stop("long", "6950")] };
  let now = NOW;
  const run = () => runBreakevens({ ...t.d, now: () => now }, cached, mids(7060));
  const quiet = console.error; console.error = () => {};
  try {
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      await run();
      const plan = Object.values(t.store.all())[0]!;
      waits.push((plan.nextTryAt - now) / MIN);
      expect(await run()).toBe(0); // too early: not tried again
      now = plan.nextTryAt;
    }
    expect(waits).toEqual([1, 2, 5, 10, 10, 10]);
  } finally { console.error = quiet; }
  expect(t.moves).toHaveLength(6);
  expect(t.lines[0]).toBe("BREAKEVEN move failed (attempt 1) for xyz:SP500 long: Propr 502; retry in 1m");
  expect(t.lines[3]).toContain("attempt 4");
  expect(t.fetches()).toBeGreaterThan(0);
});

test("if the fresh fetch itself fails the plan stays and the failure is journaled", async () => {
  const t = deps();
  t.store.add(posPlan("long", 7050));
  const failing = { ...t.d, fresh: async () => { throw new Error("desk down"); } };
  expect(await runBreakevens(failing, { positions: [pos("long", "7000")], orders: [stop("long", "6950")] }, mids(7060))).toBe(0);
  expect(t.lines[0]).toContain("could not refresh positions: desk down");
  expect(Object.keys(t.store.all())).toHaveLength(1);
});

// ---- a ladder: stops and breakeven count only the position's own stop legs, and a rung that fills later is covered too
const rest = (id: string, group: string, asset = "xyz:SP500"): Order[] => [
  { orderId: id, asset, type: "limit", side: "buy", positionSide: "long", status: "open", quantity: "1", price: "6900", reduceOnly: false, orderGroupId: group },
  { orderId: `${id}-s`, asset, type: "stop_market", side: "sell", positionSide: "long", status: "open", quantity: "1", triggerPrice: "6990", reduceOnly: true, orderGroupId: group },
];
test("currentStop is the position's own stop: the stop leg of a resting entry (an unfilled rung, or a part-filled one's remainder) is not it", () => {
  const p = pos("long", "7000");
  expect(currentStop(p, [stop("long", "6950"), ...rest("r1", "g2")])).toBe(6950); // not the tighter 6990 of the waiting rung
  expect(currentStop(p, rest("r1", "g2"))).toBeNull(); // only a rung's leg: the position has NO stop
  expect(currentStop(p, [...rest("r1", "g2").map((o) => ({ ...o, status: "partially_filled" })), stop("long", "6950")])).toBe(6950);
});

test("a breakeven that fired while a rung still rests keeps watching; when the position grows the stop is extended to the WHOLE position (never looser)", async () => {
  const resting = rest("r2", "g2");
  const t = deps(createBreakevenStore(null), "ok", { positions: [pos("long", "7000")], orders: [stop("long", "6950"), ...resting] });
  t.store.add(posPlan("long", 7050));
  expect(await runBreakevens(t.d, { positions: [pos("long", "7000")], orders: [stop("long", "6950"), ...resting] }, mids(7051))).toBe(1);
  expect(Object.values(t.store.all())).toMatchObject([{ firedQty: 2 }]); // kept, as an entry of that side still rests
  expect(t.moves).toHaveLength(1);
  // nothing changes: no second move
  expect(await runBreakevens(t.d, { positions: [pos("long", "7000")], orders: [stop("long", "7000"), ...resting] }, mids(7060))).toBe(0);
  // the rung fills: the position is 3 now; its stop is the breakeven 7000 (the rung's own leg, 6990, became the position's, but 7000 is the tightest)
  const grown = { positions: [{ ...pos("long", "6990"), quantity: "3" }], orders: [stop("long", "7000"), { ...stop("long", "6990", "xyz:SP500", "s2"), quantity: "1" }] };
  const g = deps(t.store, "ok", grown);
  expect(await runBreakevens(g.d, grown, mids(7060))).toBe(1);
  expect(g.moves).toEqual([expect.objectContaining({ quantity: 3, trigger_price: 7000, reason: expect.stringContaining("position grew from 2 to 3") })]);
  expect(g.lines[0]).toContain("stop 7000 now covers all of it");
  // the position is gone: the plan is dropped, loudly
  await runBreakevens(g.d, { positions: [], orders: [] }, mids(7060));
  expect(t.store.all()).toEqual({});
});
test("a breakeven with no entry resting is cleared after firing, as before", async () => {
  const t = deps();
  t.store.add(posPlan("long", 7050));
  await runBreakevens(t.d, { positions: [pos("long", "7000")], orders: [stop("long", "6950")] }, mids(7051));
  expect(t.store.all()).toEqual({});
});
