import { expect, test } from "bun:test";
import type { Order, Position } from "../../client/src/index";
import { detectStopouts, snapshotSeen, type Seen } from "./entries";

const pos = (asset: string, side: "long" | "short", pnl = "0", qty = "1"): Position => ({ positionId: `p-${asset}-${side}`, asset, positionSide: side, quantity: qty, entryPrice: "7000", unrealizedPnl: pnl });
const stop = (asset: string, side: "long" | "short", trigger: string): Order => ({ orderId: "s", asset, type: "stop_market", side: side === "long" ? "sell" : "buy", positionSide: side, status: "open", quantity: "1", triggerPrice: trigger, reduceOnly: true });
const sp = "xyz:SP500";

test("a snapshot keeps each open position with its stop, the price and the pnl", () => {
  expect(snapshotSeen([pos(sp, "long", "-12"), pos("xyz:CL", "short", "3", "0")], [stop(sp, "long", "6950")], { [sp]: 6960 })).toEqual([{ asset: sp, side: "long", stop: 6950, mid: 6960, unrealizedPnl: -12 }]);
});

const seen = (o: Partial<Seen> = {}): Seen[] => [{ asset: sp, side: "long", stop: 6950, mid: 6960, unrealizedPnl: -12, ...o }];

test("a position that vanished while the price is at or beyond its stop is a stop-out, for a long and a short", () => {
  expect(detectStopouts(seen(), [], { [sp]: 6949 })).toEqual([sp]);
  expect(detectStopouts(seen(), [], { [sp]: 6950 })).toEqual([sp]);
  expect(detectStopouts(seen({ side: "short", stop: 7050, mid: 7040 }), [], { [sp]: 7051 })).toEqual([sp]);
});

test("a stop-out that bounced before the next look still counts: it was losing and the last price was within 0.5% of the stop", () => {
  expect(detectStopouts(seen({ mid: 6960 }), [], { [sp]: 7100 })).toEqual([sp]); // 0.14% above the stop last time, price away now
  expect(detectStopouts(seen({ mid: 6990 }), [], { [sp]: 7100 })).toEqual([]); // 0.57% away: not close enough
});

test("a voluntary close or a take-profit does not start the cooldown: the price was nowhere near the stop, or the trade was in profit", () => {
  expect(detectStopouts(seen({ mid: 7100, unrealizedPnl: 60 }), [], { [sp]: 7100 })).toEqual([]); // closed in profit
  expect(detectStopouts(seen({ mid: 6960, unrealizedPnl: 5 }), [], { [sp]: 7100 })).toEqual([]); // in profit last time: not a stop
  expect(detectStopouts(seen({ mid: 6900, stop: 6800, unrealizedPnl: -100 }), [], { [sp]: 6950 })).toEqual([]); // a manual close at a loss, far above the stop
});

test("still open, the other side, no stop on record, or flat is not a stop-out; one entry per asset", () => {
  expect(detectStopouts(seen(), [pos(sp, "long")], { [sp]: 6900 })).toEqual([]);
  expect(detectStopouts(seen(), [pos(sp, "short")], { [sp]: 6900 })).toEqual([sp]);
  expect(detectStopouts(seen({ stop: null }), [], { [sp]: 6900 })).toEqual([]);
  expect(detectStopouts(seen(), [pos(sp, "long", "0", "0")], { [sp]: 6900 })).toEqual([sp]); // a zero-size leftover is closed
  expect(detectStopouts([...seen(), ...seen({ side: "short", stop: 7050, mid: 7040 })], [], { [sp]: 7060 })).toEqual([sp]);
});

test("the seen set is what the ledger keeps, so a stop-out is recognised across a restart", async () => {
  const { createLedger } = await import("./budget");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const f = join(mkdtempSync(join(tmpdir(), "seen-")), "spend.json");
  createLedger(f, () => 1_000_000).setSeen(seen());
  expect(detectStopouts(createLedger(f, () => 1_000_000 + 600_000).state.seen, [], { [sp]: 6940 })).toEqual([sp]);
});
