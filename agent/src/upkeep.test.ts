import { describe, expect, test } from "bun:test";
import type { LeverageInfo, Order, Position, State } from "../../client/src/index";
import { liquidationStopError } from "../../backend/src/schema";
import { createBreakevenStore, planFromOrder } from "./breakeven";
import { createUpkeep, findBrackets, furthestStop, GONE, liqLines, maxLeverage, planUpkeep } from "./upkeep";

const NOW = Date.UTC(2026, 11, 2, 12);
const SP = "xyz:SP500", NQ = "xyz:XYZ100";
const ord = (o: Partial<Order> & { orderId: string; type: string }): Order => ({ side: "sell", positionSide: "short", status: "open", asset: SP, quantity: "66.435", orderGroupId: "g1", ...o });
/** The live SP500 short: sell limit 66.435 @ 7424.9, stop 7506.5, TP 6900. */
const spShort = (): Order[] => [
  ord({ orderId: "e1", type: "limit", price: "7424.9" }),
  ord({ orderId: "s1", type: "stop_market", side: "buy", positionSide: "long", triggerPrice: "7506.5", reduceOnly: true }),
  ord({ orderId: "t1", type: "take_profit_market", side: "buy", positionSide: "long", triggerPrice: "6900", reduceOnly: true }),
];
const nqShort = (): Order[] => [
  ord({ orderId: "e2", type: "limit", price: "27480", asset: NQ, quantity: "15.7", orderGroupId: "g2" }),
  ord({ orderId: "s2", type: "stop_market", side: "buy", positionSide: "long", triggerPrice: "27830", reduceOnly: true, asset: NQ, quantity: "15.7", orderGroupId: "g2" }),
  ord({ orderId: "t2", type: "take_profit_market", side: "buy", positionSide: "long", triggerPrice: "25100", reduceOnly: true, asset: NQ, quantity: "15.7", orderGroupId: "g2" }),
];
const lev = (asset: string, leverage: number, max: number): LeverageInfo => ({ asset, leverage, max, marginMode: "isolated", proprLimit: null });
const levs = [lev(SP, 40, 40), lev(NQ, 25, 40)];

describe("pure helpers", () => {
  test("the live SP500 stop (81.6 from the entry) needs 36x or less; the stop limit at 40x is ~7499", () => {
    expect(liquidationStopError("short", 7424.9, 7506.5, 40)).not.toBeNull();
    expect(maxLeverage("short", 7424.9, 7506.5, 40)).toBe(36);
    expect(liquidationStopError("short", 7424.9, 7506.5, 36)).toBeNull();
    expect(liquidationStopError("short", 7424.9, 7506.5, 37)).not.toBeNull();
    expect(maxLeverage("short", 7424.9, 7506.5, 10)).toBe(10); // never above the cap
    expect(maxLeverage("long", 100, 1, 40)).toBeNull(); // a stop 99% away passes at no leverage (the limit at 1x is 40%)
  });
  test("furthestStop passes the buffer and sits within a cent or two of its edge", () => {
    for (const [side, entry, l] of [["long", 7000, 40], ["short", 7424.9, 40], ["long", 27480, 25]] as const) {
      const s = furthestStop(side, entry, l);
      expect(liquidationStopError(side, entry, s, l)).toBeNull();
      const loose = Math.round((side === "long" ? s - 0.02 : s + 0.02) * 100) / 100;
      expect(liquidationStopError(side, entry, loose, l)).not.toBeNull(); // two cents looser fails: it is the farthest to the cent (give or take float noise)
    }
  });
  test("findBrackets pairs a limit entry with its stop and take-profit of the same group; ignores legs without an entry", () => {
    expect(findBrackets([...spShort(), ...nqShort()]).map((b) => [b.asset, b.side, b.qty, b.price, b.stop, b.tp])).toEqual([[SP, "short", 66.435, 7424.9, 7506.5, 6900], [NQ, "short", 15.7, 27480, 27830, 25100]]);
    expect(findBrackets(spShort().slice(1))).toEqual([]);
    expect(findBrackets(spShort().slice(0, 2))).toEqual([]); // no TP leg: not ours to re-place
  });
});

describe("planUpkeep", () => {
  test("the live case: SP500 fails at 40x and goes to 36x; the NASDAQ entry at 25x is fine", () => {
    const p = planUpkeep({ positions: [], orders: [...spShort(), ...nqShort()] }, levs);
    expect(p.entries).toHaveLength(1);
    expect(p.entries[0]).toMatchObject({ asset: SP, from: 40, to: 36 });
    expect(p.stops).toEqual([]);
  });
  test("skipped, with a line: an open position on the asset, other orders resting on it, a non-isolated margin mode", () => {
    const pos = { positionId: "p", asset: SP, positionSide: "long", quantity: "1", entryPrice: "7000", unrealizedPnl: "0" } as Position;
    expect(planUpkeep({ positions: [pos], orders: spShort() }, levs).skips[0]!.text).toContain("open position");
    const other = ord({ orderId: "x", type: "limit", price: "7000", positionSide: "long", side: "buy", orderGroupId: "g9", reduceOnly: false });
    // an unrelated order without legs is a bracket-less entry: left alone and the leverage change would be refused
    expect(planUpkeep({ positions: [], orders: [...spShort(), other] }, levs).skips[0]!.text).toContain("other orders");
    expect(planUpkeep({ positions: [], orders: spShort() }, [{ ...lev(SP, 40, 40), marginMode: "cross" }])).toEqual({ entries: [], stops: [], unprotected: [], skips: [] });
  });
  test("every entry on the asset goes to the lowest leverage any of them needs", () => {
    const second = spShort().map((o) => ({ ...o, orderId: o.orderId + "b", orderGroupId: "g1b", ...(o.type === "limit" ? { price: "7400" } : {}), ...(o.type === "stop_market" ? { triggerPrice: "7480" } : {}) }));
    const p = planUpkeep({ positions: [], orders: [...spShort(), ...second] }, levs);
    expect(p.entries[0]).toMatchObject({ to: 36 });
    expect(p.entries[0]!.brackets).toHaveLength(2);
  });
  test("an open position with a stop outside the buffer gets the furthest passing stop; a stop inside it is left alone", () => {
    const pos = { positionId: "p1", asset: SP, positionSide: "short", quantity: "10", entryPrice: "7424.9", unrealizedPnl: "0" } as Position;
    const stop = (t: string) => ord({ orderId: "ps", type: "stop_market", side: "buy", triggerPrice: t, reduceOnly: true });
    const p = planUpkeep({ positions: [pos], orders: [stop("7506.5")] }, levs);
    expect(p.stops[0]).toMatchObject({ from: 7506.5, leverage: 40 });
    expect(p.stops[0]!.stop).toBeLessThan(7506.5);
    expect(liquidationStopError("short", 7424.9, p.stops[0]!.stop, 40)).toBeNull();
    expect(planUpkeep({ positions: [pos], orders: [stop("7490")] }, levs).stops).toEqual([]);
  });
});

describe("liqLines (get_state)", () => {
  test("shows the estimate, the farthest stop, the buffer used and the verdict", () => {
    const lines = liqLines({ positions: [], orders: [...spShort(), ...nqShort()] }, levs);
    expect(lines[0]).toContain("LIQ ORDER SP500 short entry=7424.9 at 40x: liq_est=7517.71");
    expect(lines[0]).toContain("OUTSIDE");
    expect(lines[0]).toContain("max leverage 36x");
    expect(lines[1]).toContain("OK");
  });
});

describe("the upkeep pass", () => {
  const fake = (o: { balance?: string; failBracket?: boolean; failBracketAt?: number; fillOnCancel?: boolean; cancelError?: (id: string) => Error | { failed: string } | null } = {}) => {
    const calls: string[] = [], placed: any[] = [], myLevs = levs.map((l) => ({ ...l }));
    let orders = [...spShort(), ...nqShort()], positions: Position[] = [];
    const st = (): State => ({ account: { balance: o.balance ?? "50000", totalUnrealizedPnl: "0", availableBalance: "40000", totalInitialMargin: orders.some((x) => x.asset === NQ) ? "17257" : "0" }, positions, orders, mids: { [SP]: 7400, [NQ]: 27000 } });
    const client = {
      state: async () => (calls.push("state"), st()),
      leverage: async () => (calls.push("leverage"), myLevs),
      cancel: async (a: any) => {
        calls.push(`cancel ${a.orderId}`);
        const e = o.cancelError?.(a.orderId);
        if (e instanceof Error) throw e;
        const gone = orders.find((x) => x.orderId === a.orderId);
        if (!gone) throw new Error("order_status_invalid"); // Propr dropped the leg with its entry
        orders = orders.filter((x) => x.orderId !== a.orderId && !(gone.type === "limit" && x.reduceOnly === true && x.orderGroupId === gone.orderGroupId)); // cancelling an entry takes its legs with it
        if (o.fillOnCancel && a.orderId === "e1") positions = [{ positionId: "p9", asset: SP, positionSide: "short", quantity: "5", entryPrice: "7424.9", unrealizedPnl: "0" } as Position]; // filled just before the cancel landed
        return { ok: true as const, orderIds: [], notify: "queued" as const, ...(e ? { failed: [{ orderId: a.orderId, error: e.failed }] } : {}) };
      },
      setLeverage: async (a: any) => {
        calls.push(`lev ${a.leverage}`);
        if (orders.some((x) => x.asset === a.asset)) throw new Error("13307 margin_config_has_open_orders"); // Propr changes leverage only while no order rests on the asset
        const l = myLevs.find((x) => x.asset === a.asset); if (l) l.leverage = a.leverage;
        return { ok: true as const, orderIds: [], notify: "queued" as const };
      },
      reduce: async (a: any) => { calls.push(`reduce ${a.triggerPrice}`); return { ok: true as const, orderIds: ["r1"], notify: "queued" as const }; },
      bracket: async (a: any) => { if (o.failBracket || placed.length === o.failBracketAt) throw new Error("rejected"); calls.push("bracket"); placed.push(a); return { ok: true as const, orderIds: ["new-e", "new-s", "new-t"], notify: "queued" as const }; },
    } as any;
    return { calls, placed, client, myLevs, cached: () => ({ positions: [], orders: [...spShort(), ...nqShort()] }) };
  };
  const mk = (f: ReturnType<typeof fake>, over: { dry?: boolean; paused?: boolean; t?: { now: number } } = {}) => {
    const journal: string[] = [], fails: string[] = [], moves: any[] = [];
    const wakes: string[] = [];
    const run = createUpkeep({ client: f.client, moveStop: async (a) => (moves.push(a), "ok"), dry: () => !!over.dry, paused: () => !!over.paused, journal: (l) => journal.push(l), fail: (m) => fails.push(m), escalate: (w) => wakes.push(w), now: () => over.t?.now ?? NOW });
    return { run, journal, fails, moves, wakes };
  };

  test("the live SP500 order: cancel the group, 36x, re-place the same bracket at the full size (margin ~13.7k)", async () => {
    const f = fake(), u = mk(f);
    expect(await u.run(f.cached())).toBe(1);
    expect(f.calls.filter((c) => /^(cancel|lev \d|bracket)/.test(c))).toEqual(["cancel e1", "cancel s1", "cancel t1", "lev 36", "bracket"]);
    expect(f.placed).toEqual([expect.objectContaining({ asset: SP, side: "short", quantity: 66.435, entryPrice: 7424.9, stop: 7506.5, takeProfit: 6900 })]);
    expect(u.journal.some((l) => l.includes("re-placed short 66.435 @ 7424.9") && l.includes("at 36x, margin ~13702"))).toBe(true);
    expect(u.fails).toEqual([]);
  });
  test("the re-place carries the upkeep flag, so the backend applies only its structural guards", async () => {
    const f = fake(), u = mk(f);
    await u.run(f.cached());
    expect(f.placed[0].upkeep).toBe(true);
  });
  test("a fill between the read and the cancel: leverage untouched, an emergency stop where Propr dropped the legs, and the decider handed the cancelled bracket", async () => {
    const f = fake({ fillOnCancel: true }), u = mk(f);
    expect(await u.run(f.cached())).toBe(0);
    expect(f.calls.filter((c) => /^(cancel|lev \d|bracket|reduce)/.test(c))).toEqual(["cancel e1", "reduce 7506.5"]); // no leverage change; the legs were already gone with the entry
    const j = u.journal.find((l) => l.startsWith("UPKEEP ABORTED"))!;
    expect(j).toContain("NOT re-placed: short 66.435 @ 7424.9 SL 7506.5 TP 6900");
    expect(j).toContain("emergency stop 7506.5 placed");
    expect(u.fails[0]).toContain("aborted");
    expect(u.wakes[0]).toContain("NOT re-placed");
  });
  test("a leg that is already gone (cancelled with its parent) is not an error; a real cancel error is", async () => {
    const gone = fake({ cancelError: (id) => (id === "s1" ? new Error("order not found") : id === "t1" ? { failed: "already cancelled" } as any : null) }), u = mk(gone);
    expect(await u.run(gone.cached())).toBe(1);
    expect(gone.calls).toContain("bracket");
    const bad = fake({ cancelError: (id) => (id === "s1" ? new Error("HTTP 500 upstream boom") : null) }), v = mk(bad);
    expect(await v.run(bad.cached())).toBe(0);
    expect(bad.calls).not.toContain("bracket");
    expect(v.journal.some((l) => l.startsWith("UPKEEP FAILED"))).toBe(true);
  });
  test("nothing is cancelled when the re-place could not pass the size guards anyway", async () => {
    const f = fake({ balance: "5000" }), u = mk(f); // 80% of 5k is below what the NASDAQ order alone uses
    expect(await u.run(f.cached())).toBe(0);
    expect(f.calls.some((c) => c.startsWith("cancel"))).toBe(false);
    expect(u.journal.some((l) => l.includes("nothing cancelled"))).toBe(true);
  });
  test("a stop that cannot be tightened because the price is already past it: the decider is woken once, not retried every 10 minutes", async () => {
    const f = fake(), t = { now: NOW }, u = mk(f, { t });
    const pos = { positionId: "p1", asset: SP, positionSide: "short", quantity: "10", entryPrice: "7424.9", unrealizedPnl: "0" } as Position;
    const orders = [ord({ orderId: "ps", type: "stop_market", side: "buy", triggerPrice: "7506.5", reduceOnly: true })];
    f.client.state = async () => ({ account: { balance: "50000", totalUnrealizedPnl: "0", availableBalance: "1", totalInitialMargin: "0" }, positions: [pos], orders, mids: { [SP]: 7510 } }); // above the furthest allowed 7499.14
    expect(await u.run({ positions: [pos], orders })).toBe(0);
    expect(u.moves).toEqual([]);
    expect(u.wakes).toHaveLength(1);
    expect(u.wakes[0]).toContain("cannot tighten past price");
    t.now = NOW + 11 * 60_000;
    await u.run({ positions: [pos], orders });
    t.now = NOW + 61 * 60_000;
    await u.run({ positions: [pos], orders });
    expect(u.wakes).toHaveLength(1); // still the same problem: no second wake
    expect(u.moves).toEqual([]);
  });
  test("the size is cut to the margin cap, and the cut is journaled", async () => {
    const f = fake({ balance: "30000" }), u = mk(f);
    await u.run(f.cached());
    expect(f.placed[0].quantity).toBe(32.693); // (0.8 x 30000 - 17257) x 36 / 7424.9
    expect(u.journal.some((l) => l.includes("cut from 66.435"))).toBe(true);
  });
  test("the entry limit and rules are not consulted: no entry slot, confidence or regime is needed (the pass has no access to them)", async () => {
    const f = fake(), u = mk(f);
    await u.run(f.cached());
    expect(f.placed).toHaveLength(1);
  });
  test("a failed re-place is journaled loudly and noted as degraded; the pass is not retried for 10 minutes", async () => {
    const f = fake({ failBracket: true }), t = { now: NOW }, u = mk(f, { t });
    expect(await u.run(f.cached())).toBe(0);
    expect(u.journal.find((l) => l.startsWith("UPKEEP FAILED"))).toContain("flat");
    expect(u.fails[0]).toContain("upkeep on SP500 failed");
    const n = f.calls.length;
    await u.run(f.cached());
    expect(f.calls.length).toBe(n); // backing off: not even a state read
    t.now = NOW + 11 * 60_000;
    await u.run(f.cached());
    expect(f.calls.length).toBeGreaterThan(n);
  });
  test("dry run and pause only say what would be done", async () => {
    for (const over of [{ dry: true }, { paused: true }]) {
      const f = fake(), u = mk(f, over);
      expect(await u.run(f.cached())).toBe(0);
      expect(f.calls.filter((c) => /^(cancel|lev \d|bracket)/.test(c))).toEqual([]);
      expect(u.journal[0]).toMatch(/^(DRY would|PAUSED, not done): UPKEEP SP500/);
    }
  });
  test("nothing wrong, nothing touched; a healthy account costs no desk call but the 10-minute leverage read", async () => {
    const f = fake(), u = mk(f);
    const ok = { positions: [], orders: nqShort() };
    await u.run(ok);
    await u.run(ok);
    expect(f.calls).toEqual(["leverage"]);
  });
  const posWorld = () => {
    const f = fake(), u = mk(f);
    const pos = { positionId: "p1", asset: SP, positionSide: "short", quantity: "10", entryPrice: "7424.9", unrealizedPnl: "0" } as Position;
    const orders = [ord({ orderId: "ps", type: "stop_market", side: "buy", triggerPrice: "7506.5", reduceOnly: true })];
    f.client.state = async () => ({ account: { balance: "50000", totalUnrealizedPnl: "0", availableBalance: "1", totalInitialMargin: "0" }, positions: [pos], orders, mids: { [SP]: 7400 } });
    return { f, u, pos, orders };
  };
  test("an open position's loose stop is tightened through move_stop; its leverage is never touched", async () => {
    const { f, u, pos, orders } = posWorld();
    expect(await u.run({ positions: [pos], orders })).toBe(1);
    expect(f.calls.some((c) => /^lev \d/.test(c))).toBe(false);
    expect(u.moves[0]).toMatchObject({ position_id: "p1", asset: SP, position_side: "short", quantity: 10 });
    expect(u.moves[0].trigger_price).toBeLessThan(7506.5);
  });
  test("an open position with NO stop wakes the decider at once, again only after 30 minutes", async () => {
    const t = { now: NOW }, f = fake(), u = mk(f, { t });
    const pos = { positionId: "p1", asset: SP, positionSide: "short", quantity: "10", entryPrice: "7424.9", unrealizedPnl: "0" } as Position;
    f.client.state = async () => ({ account: { balance: "50000", totalUnrealizedPnl: "0", availableBalance: "1", totalInitialMargin: "0" }, positions: [pos], orders: [], mids: { [SP]: 7400 } });
    await u.run({ positions: [pos], orders: [] }); // no orders at all is not "nothing to do"
    expect(u.wakes).toHaveLength(1);
    expect(u.wakes[0]).toContain("SP500 short position 10 has NO stop order");
    t.now = NOW + 10 * 60_000;
    await u.run({ positions: [pos], orders: [] });
    expect(u.wakes).toHaveLength(1);
    t.now = NOW + 31 * 60_000;
    await u.run({ positions: [pos], orders: [] });
    expect(u.wakes).toHaveLength(2);
  });
  test("a re-place that fails part-way hands over only the bracket that is not back on the book", async () => {
    const second = spShort().map((o) => ({ ...o, orderId: o.orderId + "b", orderGroupId: "g1b", ...(o.type === "limit" ? { price: "7400" } : {}), ...(o.type === "stop_market" ? { triggerPrice: "7480" } : {}) }));
    const f = fake({ failBracketAt: 1 }), u = mk(f);
    const cached = { positions: [], orders: [...spShort(), ...second, ...nqShort()] };
    f.client.state = async () => ({ account: { balance: "50000", totalUnrealizedPnl: "0", availableBalance: "1", totalInitialMargin: "0" }, positions: [], orders: cached.orders, mids: { [SP]: 7400 } });
    await u.run(cached);
    expect(u.wakes[0]).toContain("short 66.435 @ 7400 SL 7480 TP 6900");
    expect(u.wakes[0]).not.toContain("@ 7424.9");
  });
  test("only Propr's not-found / already-done phrases count as a gone order; 'cannot be cancelled' does not", () => {
    for (const gone of ["order_status_invalid", "13092 order status invalid", "Order not found", "order does not exist", "Order has already been cancelled", "already filled", "HTTP 404"]) expect(GONE.test(gone)).toBe(true);
    for (const real of ["order cannot be cancelled", "cancel failed: cancelled orders cannot be modified upstream is down", "HTTP 500 boom", "could not cancel"]) expect(GONE.test(real)).toBe(false);
  });
  test("a breakeven plan on the cancelled entry moves to the new order", async () => {
    const f = fake(), journal: string[] = [];
    const store = createBreakevenStore(null);
    store.add(planFromOrder({ orderId: "e1", asset: SP, side: "short", at: 7300 }, []));
    const run = createUpkeep({ client: f.client, moveStop: async () => "ok", dry: () => false, paused: () => false, journal: (l) => journal.push(l), fail: () => {}, breakeven: store, now: () => NOW });
    await run(f.cached());
    expect(Object.values(store.all()).map((p) => [p.orderId, p.at])).toEqual([["new-e", 7300]]);
  });
});
