import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Position } from "../../client/src/index";
import { breakevenError, createBreakevenStore, evalBreakevens, runBreakevens } from "./breakeven";

const pos = (side: "long" | "short", entry: string, asset = "xyz:SP500"): Position => ({ positionId: `p-${asset}-${side}`, asset, positionSide: side, quantity: "2", entryPrice: entry, unrealizedPnl: "0" });
const mids = (sp: number) => ({ "xyz:SP500": sp });
const file = () => join(mkdtempSync(join(tmpdir(), "be-")), "breakeven.json");

test("a long fires once the mid is at or above its price, a short once at or below", () => {
  const map = { "xyz:SP500 long": { at: 7050, armed: false }, "xyz:XYZ100 short": { at: 26900, armed: false } };
  const book = [pos("long", "7000"), pos("short", "27000", "xyz:XYZ100")];
  expect(evalBreakevens(map, book, { "xyz:SP500": 7049.9, "xyz:XYZ100": 26901 }).due).toEqual([]);
  const r = evalBreakevens(map, book, { "xyz:SP500": 7050, "xyz:XYZ100": 26900 });
  expect(r.due.map((d) => [d.position.asset, d.at])).toEqual([["xyz:SP500", 7050], ["xyz:XYZ100", 26900]]);
  expect(r.next).toEqual({}); // fired entries are cleared
});

test("an entry waits for its position, and is dropped once an armed position is gone", () => {
  const map = { "xyz:SP500 long": { at: 7050, armed: false } };
  const waiting = evalBreakevens(map, [], mids(7100)); // a resting limit entry: never crossed without a position
  expect(waiting.due).toEqual([]);
  expect(waiting.next).toEqual(map);
  const armed = evalBreakevens(map, [pos("long", "7000")], mids(7010));
  expect(armed.next["xyz:SP500 long"]).toEqual({ at: 7050, armed: true });
  expect(evalBreakevens(armed.next, [], mids(7010)).next).toEqual({}); // the trade ended: no stale plan for the next one
});

test("the other side of the same asset is a different plan", () => {
  const r = evalBreakevens({ "xyz:SP500 short": { at: 6950, armed: false } }, [pos("long", "7000")], mids(6900));
  expect(r.due).toEqual([]);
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

test("the store survives a restart, replaces per asset and side, and a broken file is empty", () => {
  const f = file();
  const a = createBreakevenStore(f);
  a.set("xyz:SP500", "long", 7050);
  a.set("xyz:SP500", "long", 7060);
  expect(createBreakevenStore(f).all()).toEqual({ "xyz:SP500 long": { at: 7060, armed: false } });
  require("node:fs").writeFileSync(f, "{nope");
  expect(createBreakevenStore(f).all()).toEqual({});
});

const deps = (store = createBreakevenStore(null), out = "ok") => {
  const moves: any[] = [], lines: string[] = [];
  return { moves, lines, store, d: { store, journal: (l: string) => void lines.push(l), moveStop: async (a: any) => (moves.push(a), out) } };
};

test("the wake loop moves a long's stop to its entry once, logs the event and clears the plan (idempotent)", async () => {
  const t = deps();
  t.store.set("xyz:SP500", "long", 7050);
  expect(await runBreakevens(t.d, [pos("long", "7000")], mids(7040))).toBe(0);
  expect(await runBreakevens(t.d, [pos("long", "7000")], mids(7051))).toBe(1);
  expect(t.moves).toEqual([{ position_id: "p-xyz:SP500-long", asset: "xyz:SP500", position_side: "long", quantity: 2, trigger_price: 7000, reason: "breakeven: price crossed 7050" }]);
  expect(t.lines[0]).toContain("BREAKEVEN xyz:SP500 long: price crossed 7050, stop to entry 7000");
  expect(await runBreakevens(t.d, [pos("long", "7000")], mids(7100))).toBe(0); // cleared: no second move
  expect(t.moves).toHaveLength(1);
});

test("the same for a short", async () => {
  const t = deps();
  t.store.set("xyz:CL", "short", 58);
  await runBreakevens(t.d, [pos("short", "60", "xyz:CL")], { "xyz:CL": 57.9 });
  expect(t.moves[0]).toMatchObject({ asset: "xyz:CL", position_side: "short", trigger_price: 60 });
  expect(t.store.all()).toEqual({});
});

test("paused keeps the plan for later; a dry run counts as done; an error keeps the plan", async () => {
  const paused = deps(undefined, "PAUSED: the operator paused the agent");
  paused.store.set("xyz:SP500", "long", 7050);
  await runBreakevens(paused.d, [pos("long", "7000")], mids(7060));
  expect(paused.store.all()["xyz:SP500 long"]).toEqual({ at: 7050, armed: true });
  expect(paused.lines).toEqual([]);

  const dry = deps(undefined, "DRY_RUN: not sent.");
  dry.store.set("xyz:SP500", "long", 7050);
  await runBreakevens(dry.d, [pos("long", "7000")], mids(7060));
  expect(dry.store.all()).toEqual({});
  expect(dry.lines[0]).toContain("dry run, not sent");

  const lines: string[] = [], store = createBreakevenStore(null);
  store.set("xyz:SP500", "long", 7050);
  const quiet = console.error; console.error = () => {};
  await runBreakevens({ store, journal: (l) => void lines.push(l), moveStop: async () => { throw new Error("stop must be below the mid"); } }, [pos("long", "7000")], mids(7060));
  console.error = quiet;
  expect(store.all()["xyz:SP500 long"]).toEqual({ at: 7050, armed: true });
  expect(lines).toEqual([]);
});
