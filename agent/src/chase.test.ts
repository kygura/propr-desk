import { describe, expect, test } from "bun:test";
import type { Order, Position } from "../../client/src/index";
import { chasePrice, createChaser, createChaseStore, parseBias, type ChaseJob } from "./chase";

const T0 = Date.UTC(2026, 11, 3, 14, 30);
const SP = "xyz:SP500";
const job = (over: Partial<ChaseJob> = {}): ChaseJob => ({ id: "j1", asset: SP, side: "short", qty: 10, stop: 7437, tp: 6000, leverage: 5, firstPx: 7000, startedAt: T0, entryId: "e1", px: 6996.5, ...over });
const entry = (px: number, status = "open"): Order => ({ orderId: "e1", asset: SP, type: "limit", side: "sell", positionSide: "short", status, quantity: "10", price: String(px), reduceOnly: false, orderGroupId: "g" });
const pos = { positionId: "p1", asset: SP, positionSide: "short", quantity: "10", entryPrice: "6996.5", unrealizedPnl: "0" } as Position;

describe("parseBias / chasePrice", () => {
  test("the newest BIAS line wins; none is null", () => {
    expect(parseBias("- 12:00Z [agent]: BIAS short, confidence 70%\n- 13:00Z [agent]: held\n- 14:00Z [agent]: BIAS long, confidence 60%, invalidation 7100\n- 14:10Z [agent]: noted")).toBe("long");
    expect(parseBias("BIAS flat, confidence 50%")).toBe("flat");
    expect(parseBias("nothing here")).toBeNull();
  });
  test("the chase limit sits through the mid on the marketable side, to 5 significant figures", () => {
    expect(chasePrice("short", 7000, 0.05, SP)).toBe(6996.5);
    expect(chasePrice("long", 7000, 0.05, SP)).toBe(7003.5);
    expect(chasePrice("long", 60.123, 0.05, "xyz:CL")).toBe(60.153);
  });
  test("the Hyperliquid perp rule: 5 significant figures AND at most 6 - szDecimals decimals (WTI has 3: 9.87654 gives 3 dp)", () => {
    expect(chasePrice("long", 9.87654, 0, "xyz:CL")).toBe(9.877); // 5 sig figs would allow 4 dp: the decimals cap is 3
    expect(chasePrice("long", 64.1234, 0, "xyz:BRENTOIL")).toBe(64.123); // BRENT has 2 decimals: 4 allowed, 5 sig figs gives 3
    expect(chasePrice("long", 9.87654, 0, "xyz:CL", 3)).toBe(9.88); // a retry rounds one figure coarser
  });
});

describe("the chase loop", () => {
  const world = (o: { orders: Order[]; positions?: Position[]; mid?: number; cancelFills?: boolean; failBracket?: boolean | string; failReduce?: boolean; t?: { now: number }; cfg?: object }) => {
    const calls: string[] = [], journal: string[] = [], fails: string[] = [], placed: any[] = [], wakes: string[] = [];
    let orders = [...o.orders], positions = [...(o.positions ?? [])];
    const store = createChaseStore(null);
    store.add(job());
    const client = {
      state: async () => ({ account: { balance: "50000", totalUnrealizedPnl: "0", availableBalance: "1", totalInitialMargin: "0" }, positions, orders, mids: { [SP]: o.mid ?? 7000 } }),
      cancel: async (a: any) => { calls.push(`cancel ${a.orderId}`); if (o.cancelFills) positions = [pos]; orders = orders.filter((x) => x.orderId !== a.orderId); return { ok: true as const, orderIds: [], notify: "queued" as const }; },
      bracket: async (a: any) => { if (o.failBracket) throw new Error(typeof o.failBracket === "string" ? o.failBracket : "rejected"); calls.push(`bracket ${a.entryPrice}`); placed.push(a); orders = [{ ...entry(a.entryPrice), orderId: "e2" }]; return { ok: true as const, orderIds: ["e2"], notify: "queued" as const }; },
      reduce: async (a: any) => { if (o.failReduce) throw new Error("HTTP 500"); calls.push(`reduce ${a.type} ${a.triggerPrice ?? ""}`); return { ok: true as const, orderIds: ["r"], notify: "queued" as const }; },
    } as any;
    const run = createChaser({ client, store, cfg: () => ({ chaseMaxSlipPct: 0.05, chaseMaxPct: 0.4, chaseMaxMin: 20, ...o.cfg }), journal: (l) => journal.push(l), fail: (m) => fails.push(m), escalate: (w) => wakes.push(w), now: () => o.t?.now ?? T0 + 60_000 });
    return { run, store, calls, journal, fails, placed, wakes };
  };

  test("re-prices every poll: cancel, look, place the same bracket at the new touch; a limit still at the touch is left alone", async () => {
    const w = world({ orders: [entry(6996.5)], mid: 6990 }); // the thesis keeps falling
    await w.run();
    expect(w.calls).toEqual(["cancel e1", "bracket 6986.5"]);
    expect(w.placed[0]).toMatchObject({ side: "short", quantity: 10, stop: 7437, takeProfit: 6000, upkeep: true });
    expect(w.store.all()[0]).toMatchObject({ entryId: "e2", px: 6986.5, firstPx: 7000 });
    expect(w.journal.at(-1)).toContain("re-priced");
    w.calls.length = 0;
    await w.run(); // mid unchanged: the order is at the touch
    expect(w.calls).toEqual([]);
  });
  test("filled (the entry is gone and a position is there): done, journaled", async () => {
    const w = world({ orders: [], positions: [pos] });
    await w.run();
    expect(w.store.all()).toEqual([]);
    expect(w.journal[0]).toContain("CHASE FILLED");
  });
  test("a partial fill stops the chase and leaves the order and its legs alone", async () => {
    const w = world({ orders: [entry(6996.5, "partially_filled")], mid: 6990 });
    await w.run();
    expect(w.calls).toEqual([]);
    expect(w.store.all()).toEqual([]);
    expect(w.journal[0]).toContain("CHASE PARTIAL FILL");
  });
  test("a fill that lands while re-pricing stops the chase and gets a stop back if Propr dropped the legs", async () => {
    const w = world({ orders: [entry(6996.5)], mid: 6990, cancelFills: true });
    await w.run();
    expect(w.calls).toEqual(["cancel e1", "reduce stop_market 7437"]);
    expect(w.store.all()).toEqual([]);
    expect(w.journal.some((l) => l.includes("filled while re-pricing") && l.includes("emergency stop 7437 placed"))).toBe(true);
  });
  test("abandoned when price has run 0.4% from the first chase price in the thesis direction", async () => {
    const w = world({ orders: [entry(6996.5)], mid: 6971 }); // 7000 less 0.41%
    await w.run();
    expect(w.calls).toEqual(["cancel e1"]);
    expect(w.store.all()).toEqual([]);
    expect(w.journal.at(-1)).toContain("CHASE ABANDONED");
    expect(w.journal.at(-1)).toContain("ran 0.4%");
  });
  test("abandoned after chaseMaxMin minutes; price moving the other way is not a run", async () => {
    const late = world({ orders: [entry(6996.5)], mid: 7000, t: { now: T0 + 21 * 60_000 } });
    await late.run();
    expect(late.journal.at(-1)).toContain("20 minutes passed");
    const back = world({ orders: [entry(6996.5)], mid: 7040 }); // against the short: re-priced, not abandoned
    await back.run();
    expect(back.store.all()).toHaveLength(1);
  });
  test("a rejected place is retried on the next poll at a fresh touch, one significant figure coarser for a price error", async () => {
    const w = world({ orders: [entry(6996.5)], mid: 6990.123, failBracket: "invalid price: not a multiple of the tick size" });
    await w.run(); // cancel, then the place is rejected
    expect(w.calls).toEqual(["cancel e1"]);
    expect(w.store.all()[0]).toMatchObject({ entryId: "", rejections: 1, sig: 4 });
    expect(w.journal.at(-1)).toContain("rejected (1/3)");
    expect(w.wakes).toEqual([]);
    expect(w.fails).toEqual([]);
  });
  test("the retry places at the fresh touch, rounded coarser, and clears the rejection count", async () => {
    const w = world({ orders: [], mid: 6990.123 });
    w.store.add(job({ entryId: "", rejections: 1, sig: 4, lastError: "bad tick" }));
    await w.run();
    expect(w.calls).toEqual(["bracket 6987"]); // 6990.123 less 0.05% = 6986.63: four significant figures
    expect(w.store.all()[0]).toMatchObject({ entryId: "e2", px: 6987, rejections: 0 });
  });
  test("after 3 rejections in a row the decider is woken, the phone is told, and nothing is degraded", async () => {
    const w = world({ orders: [entry(6996.5)], mid: 6990, failBracket: "invalid price tick" });
    await w.run(); await w.run(); await w.run();
    expect(w.store.all()).toEqual([]);
    expect(w.wakes).toHaveLength(1);
    expect(w.wakes[0]).toBe("chase ended (rejected 3 times in a row, last error: invalid price tick): SP500 short, thesis entry unfilled");
    expect(w.fails).toEqual([]);
    expect(w.journal.at(-1)).toContain("CHASE ABANDONED");
  });
  test("a non-price rejection ends the chase at once with a hand-back, not a degraded flag", async () => {
    const w = world({ orders: [entry(6996.5)], mid: 6990, failBracket: "insufficient margin" });
    await w.run();
    expect(w.store.all()).toEqual([]);
    expect(w.wakes[0]).toContain("chase ended (the order was rejected for a reason other than its price, last error: insufficient margin): SP500 short, thesis entry unfilled");
    expect(w.fails).toEqual([]);
  });
  test("the run / time bounds also hand back to the decider", async () => {
    const w = world({ orders: [entry(6996.5)], mid: 6971 });
    await w.run();
    expect(w.wakes[0]).toContain("chase ended (price 6971 ran 0.4%");
    expect(w.fails).toEqual([]);
  });
  test("an unsafe naked position (filled while re-pricing, and the emergency stop fails) is still degraded", async () => {
    const w = world({ orders: [entry(6996.5)], mid: 6990, cancelFills: true, failReduce: true });
    await w.run();
    expect(w.fails.join(" ")).toContain("a position has no stop");
    expect(w.wakes).toEqual([]); // the position is the story, not an unfilled entry
  });
});
