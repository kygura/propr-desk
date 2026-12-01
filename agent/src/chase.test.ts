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
    expect(chasePrice("short", 7000, 0.05)).toBe(6996.5);
    expect(chasePrice("long", 7000, 0.05)).toBe(7003.5);
    expect(chasePrice("long", 60.123, 0.05)).toBe(60.153);
  });
});

describe("the chase loop", () => {
  const world = (o: { orders: Order[]; positions?: Position[]; mid?: number; cancelFills?: boolean; failBracket?: boolean; t?: { now: number }; cfg?: object }) => {
    const calls: string[] = [], journal: string[] = [], fails: string[] = [], placed: any[] = [];
    let orders = [...o.orders], positions = [...(o.positions ?? [])];
    const store = createChaseStore(null);
    store.add(job());
    const client = {
      state: async () => ({ account: { balance: "50000", totalUnrealizedPnl: "0", availableBalance: "1", totalInitialMargin: "0" }, positions, orders, mids: { [SP]: o.mid ?? 7000 } }),
      cancel: async (a: any) => { calls.push(`cancel ${a.orderId}`); if (o.cancelFills) positions = [pos]; orders = orders.filter((x) => x.orderId !== a.orderId); return { ok: true as const, orderIds: [], notify: "queued" as const }; },
      bracket: async (a: any) => { if (o.failBracket) throw new Error("rejected"); calls.push(`bracket ${a.entryPrice}`); placed.push(a); orders = [{ ...entry(a.entryPrice), orderId: "e2" }]; return { ok: true as const, orderIds: ["e2"], notify: "queued" as const }; },
      reduce: async (a: any) => { calls.push(`reduce ${a.type} ${a.triggerPrice ?? ""}`); return { ok: true as const, orderIds: ["r"], notify: "queued" as const }; },
    } as any;
    const run = createChaser({ client, store, cfg: () => ({ chaseMaxSlipPct: 0.05, chaseMaxPct: 0.4, chaseMaxMin: 20, ...o.cfg }), journal: (l) => journal.push(l), fail: (m) => fails.push(m), now: () => o.t?.now ?? T0 + 60_000 });
    return { run, store, calls, journal, fails, placed };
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
  test("a failed re-place ends the chase loudly (flat is the safe state)", async () => {
    const w = world({ orders: [entry(6996.5)], mid: 6990, failBracket: true });
    await w.run();
    expect(w.store.all()).toEqual([]);
    expect(w.journal.at(-1)).toContain("CHASE FAILED");
    expect(w.fails[0]).toContain("chase on SP500 failed");
  });
});
