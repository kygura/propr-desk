import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type DeskClient, type State } from "../../client/src/index";
import { createBreakevenStore } from "./breakeven";
import { makeTools, MAX_ENTRY_NOTIONAL } from "./tools";

const realFetch = globalThis.fetch;
let fetched: string[]; // every URL anything tried to fetch
let journal: string[];
let sent: { tool: string; args: any }[]; // what reached the (fake) desk client
const thesisFile = join(mkdtempSync(join(tmpdir(), "thesis-")), "THESIS.md");

const state = (over: Partial<State["account"]> = {}): State => ({
  account: { balance: "50000", totalUnrealizedPnl: "0", availableBalance: "40000", totalInitialMargin: "10000", ...over },
  positions: [],
  orders: [],
  mids: { "xyz:SP500": 7000, "xyz:XYZ100": 27000, "xyz:GOLD": 4000, "xyz:CL": 60, "xyz:BRENTOIL": 64 },
});

const levs = (sp = 40, nq = 25) => [
  { asset: "xyz:SP500", leverage: sp, max: 40, marginMode: "isolated" },
  { asset: "xyz:XYZ100", leverage: nq, max: 40, marginMode: "isolated" },
  { asset: "xyz:GOLD", leverage: 20, max: 20, marginMode: "isolated" },
  { asset: "xyz:CL", leverage: 10, max: 10, marginMode: "isolated" },
  { asset: "xyz:BRENTOIL", leverage: 10, max: 10, marginMode: "isolated" },
];
let levReads: number;
function fakeClient(s: State = state(), lev = levs()): DeskClient {
  const rec = (tool: string) => async (args: any) => (sent.push({ tool, args }), { ok: true as const, orderIds: ["o1"], notify: "queued" as const });
  return { state: async () => s, leverage: async () => (levReads++, lev), setLeverage: rec("setLeverage"), bracket: rec("bracket"), reduce: rec("reduce"), moveStop: rec("moveStop"), close: rec("close"), cancel: rec("cancel") } as DeskClient;
}

const tool = (client: DeskClient, dry: boolean, name: string, paused = false) => {
  const t = makeTools({ client, dry: () => dry, paused: () => paused, journal: (l) => journal.push(l), thesisFile }).find((x) => x.name === name)!;
  return (input: object) => t.run(input);
};
const bracket = { asset: "xyz:SP500", side: "long", quantity: 1, stop: 6950, take_profit: 7200, reason: "t" };

beforeEach(() => {
  fetched = []; journal = []; sent = []; levReads = 0;
  globalThis.fetch = (async (url: any) => {
    fetched.push(String(url));
    throw new Error("network is off in tests");
  }) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

describe("open_bracket guards", () => {
  test("rejects a bad asset", async () => {
    await expect(tool(fakeClient(), false, "open_bracket")({ ...bracket, asset: "BTC" })).rejects.toThrow("asset must be one of");
  });
  test("rejects stop / TP on the wrong side", async () => {
    const run = tool(fakeClient(), false, "open_bracket");
    await expect(run({ ...bracket, stop: 7100 })).rejects.toThrow("Long needs");
    await expect(run({ ...bracket, side: "short", stop: 6900, take_profit: 6800 })).rejects.toThrow("Short needs");
    expect(sent).toEqual([]);
  });
  test("rejects a bad quantity tick", async () => {
    await expect(tool(fakeClient(), false, "open_bracket")({ ...bracket, quantity: 1.0001 })).rejects.toThrow("at most 3 decimals");
  });
  test("rejects notional over the cap", async () => {
    const qty = Math.ceil(MAX_ENTRY_NOTIONAL / 7000) + 1;
    await expect(tool(fakeClient(), false, "open_bracket")({ ...bracket, quantity: qty })).rejects.toThrow("exceeds cap");
  });
  test("rejects a margin breach using account margin", async () => {
    // 10k used + 8 * 7000 / 40x = 11.4k is fine; with 39k already used the same order breaches 80% of 50k
    const ok = await tool(fakeClient(), false, "open_bracket")({ ...bracket, quantity: 8 });
    expect(JSON.parse(ok).ok).toBe(true);
    const full = fakeClient(state({ totalInitialMargin: "39000" }));
    await expect(tool(full, false, "open_bracket")({ ...bracket, quantity: 80 })).rejects.toThrow("over 80% of balance");
  });
  test("a valid order reaches the client with snake_case mapped and the reason as note", async () => {
    await tool(fakeClient(), false, "open_bracket")({ ...bracket, entry_price: 7010 });
    expect(sent).toEqual([{ tool: "bracket", args: { asset: "xyz:SP500", side: "long", quantity: 1, stop: 6950, takeProfit: 7200, entryPrice: 7010, note: "t" } }]);
  });
});

describe("leverage", () => {
  const long = { ...bracket, stop: 6950 }; // 0.71% stop distance: inside the liquidation at 40x (1.25%)
  test("the margin check uses the desk's leverage, not a constant", async () => {
    // 10k used + 12 * 7000 = 84k notional: 12.1k margin at 40x passes the 40k cap, 52k at 2x does not
    await expect(tool(fakeClient(state(), levs(2)), false, "open_bracket")({ ...long, quantity: 12 })).rejects.toThrow("at 2x leverage");
    const ok = await tool(fakeClient(state(), levs(40)), false, "open_bracket")({ ...long, quantity: 12 });
    expect(JSON.parse(ok).ok).toBe(true);
  });
  test("open_bracket re-reads leverage right before its guard; get_state reuses one read per tick", async () => {
    const client = fakeClient();
    const t = makeTools({ client, dry: () => false, paused: () => false, journal: () => {}, thesisFile });
    const run = (n: string, i: object) => t.find((x) => x.name === n)!.run(i);
    await run("get_state", {});
    await run("get_state", {});
    expect(levReads).toBe(1);
    await run("open_bracket", long);
    await run("open_bracket", long);
    expect(levReads).toBe(3);
  });
  test("a leverage raised mid-tick tightens the guard at once", async () => {
    let lev = levs(10);
    const client = { ...fakeClient(), leverage: async () => lev } as DeskClient;
    const t = makeTools({ client, dry: () => false, paused: () => false, journal: () => {}, thesisFile });
    const run = (i: object) => t.find((x) => x.name === "open_bracket")!.run(i);
    await run({ ...long, stop: 6800 }); // 10x: liquidation 6650, so 6800 is fine
    lev = levs(40); // the desk is raised to 40x before the next call
    await expect(run({ ...long, stop: 6800 })).rejects.toThrow("too close");
  });
  test("only isolated margin is accepted", async () => {
    const cross = levs().map((l) => ({ ...l, marginMode: "cross" }));
    await expect(tool(fakeClient(state(), cross), false, "open_bracket")(long)).rejects.toThrow("only isolated margin is allowed");
    expect(sent).toEqual([]);
  });
  test("an asset whose leverage could not be read is refused", async () => {
    const broken = [{ asset: "xyz:SP500", error: "Propr 500" }, levs()[1]!];
    await expect(tool(fakeClient(state(), broken as any), false, "open_bracket")(long)).rejects.toThrow("no leverage known for xyz:SP500: Propr 500");
  });
  test("get_state says when leverage is unavailable, for one asset or both", async () => {
    const one = await tool(fakeClient(state(), [{ asset: "xyz:SP500", error: "Propr 500" }, levs()[1]!] as any), false, "get_state")({});
    expect(one).toContain("LEV xyz:SP500 unavailable: Propr 500");
    expect(one).toContain("LEV xyz:XYZ100 25x isolated max=40");
    const adv = await tool(fakeClient(state(), levs().map((l) => ({ ...l, proprLimit: 10 })) as any), false, "get_state")({});
    expect(adv).toContain("LEV xyz:SP500 40x isolated max=40 propr_limit=10x (advisory only");
    const client = { ...fakeClient(), leverage: async () => { throw new Error("desk down"); } } as DeskClient;
    const all = await tool(client, false, "get_state")({});
    expect(all).toContain("LEV xyz:SP500 unavailable: desk down");
    expect(all).toContain("LEV xyz:XYZ100 unavailable: desk down");
  });
  test("a stop beyond 80% of the liquidation distance is rejected, a closer one passes", async () => {
    // 40x: liquidation 1.25% from entry (87.5), the stop must stay within 70: long above 6930, short below 7070
    await expect(tool(fakeClient(), false, "open_bracket")({ ...long, stop: 6920 })).rejects.toThrow("too close to the estimated liquidation price 6912.50");
    await tool(fakeClient(), false, "open_bracket")({ ...long, stop: 6935 });
    await expect(tool(fakeClient(), false, "open_bracket")({ ...long, side: "short", stop: 7080, take_profit: 6800 })).rejects.toThrow("too close to the estimated liquidation price 7087.50");
    await tool(fakeClient(), false, "open_bracket")({ ...long, side: "short", stop: 7065, take_profit: 6800 });
    expect(sent).toHaveLength(2);
  });
  test("a market entry is checked against the current mid", async () => {
    // mid 7000, no entry_price: same limits as an entry at 7000
    await expect(tool(fakeClient(), false, "open_bracket")({ ...long, stop: 6925 })).rejects.toThrow("too close");
    // a limit entry at 7100 moves the limit with it: 7100 - 70.. = 7010 is the floor
    await expect(tool(fakeClient(), false, "open_bracket")({ ...long, entry_price: 7100, stop: 7000, take_profit: 7300 })).rejects.toThrow("too close");
  });
  test("lower leverage widens the room for the stop", async () => {
    await tool(fakeClient(state(), levs(10)), false, "open_bracket")({ ...long, stop: 6900 });
    expect(sent).toHaveLength(1);
  });
  test("set_leverage sends the whole number to the desk and rejects bad values", async () => {
    const run = tool(fakeClient(), false, "set_leverage");
    await expect(run({ asset: "xyz:SP500", leverage: 41, reason: "t" })).rejects.toThrow("whole number from 1 to 40");
    await expect(run({ asset: "xyz:SP500", leverage: 12.5, reason: "t" })).rejects.toThrow("whole number");
    await expect(run({ asset: "BTC", leverage: 5, reason: "t" })).rejects.toThrow("asset must be one of");
    await run({ asset: "xyz:XYZ100", leverage: 30, reason: "t" });
    expect(sent).toEqual([{ tool: "setLeverage", args: { asset: "xyz:XYZ100", leverage: 30, note: "t" } }]);
  });
  test("set_leverage is refused while paused or dry, and nothing is sent", async () => {
    const a = { asset: "xyz:SP500", leverage: 20, reason: "t" };
    expect(await tool(fakeClient(), false, "set_leverage", true)(a)).toStartWith("PAUSED");
    expect(await tool(fakeClient(), true, "set_leverage")(a)).toStartWith("DRY_RUN");
    expect(sent).toEqual([]);
  });
});

describe("cancel_order protection guard", () => {
  const withOrders = (orders: any[], positions: any[]) => fakeClient({ ...state(), orders, positions });
  const stop = { orderId: "s1", asset: "xyz:SP500", type: "stop_market", side: "sell", positionSide: "long", status: "open", quantity: "1", reduceOnly: true };
  const entry = { orderId: "e1", asset: "xyz:SP500", type: "limit", side: "buy", positionSide: "long", status: "open", quantity: "1", price: "6990", reduceOnly: false };
  const pos = { positionId: "p", asset: "xyz:SP500", positionSide: "long", quantity: "1", entryPrice: "7000", unrealizedPnl: "0" };
  test("a stop or TP leg is refused while the asset has an open position, and the model is pointed to move_stop", async () => {
    const c = withOrders([stop, { ...stop, orderId: "t1", type: "take_profit_market" }], [pos]);
    await expect(tool(c, false, "cancel_order")({ order_id: "s1", reason: "t" })).rejects.toThrow("Use move_stop");
    await expect(tool(c, false, "cancel_order")({ order_id: "t1", reason: "t" })).rejects.toThrow("refusing to cancel");
    expect(sent).toEqual([]);
  });
  test("allowed without a position, for entries, for the other asset and for unknown ids", async () => {
    await tool(withOrders([stop], []), false, "cancel_order")({ order_id: "s1", reason: "t" });
    await tool(withOrders([entry], [pos]), false, "cancel_order")({ order_id: "e1", reason: "t" });
    await tool(withOrders([{ ...stop, asset: "xyz:XYZ100" }], [pos]), false, "cancel_order")({ order_id: "s1", reason: "t" });
    await tool(withOrders([], [pos]), false, "cancel_order")({ order_id: "gone", reason: "t" });
    expect(sent).toHaveLength(4);
  });
});

describe("five markets", () => {
  const gold = { asset: "xyz:GOLD", side: "long", quantity: 1, stop: 3950, take_profit: 4200, reason: "t" }; // mid 4000
  test("a bracket on every market is accepted and mapped to its own asset", async () => {
    const t = tool(fakeClient(), false, "open_bracket");
    await t(gold);
    await t({ asset: "xyz:CL", side: "short", quantity: 5, stop: 60.5, take_profit: 55, reason: "t" });
    await t({ asset: "xyz:BRENTOIL", side: "long", quantity: 5, stop: 63.5, take_profit: 70, reason: "t" });
    expect(sent.map((s) => s.args.asset)).toEqual(["xyz:GOLD", "xyz:CL", "xyz:BRENTOIL"]);
  });
  test("the liquidation guard uses each market's own leverage: GOLD 20x allows 2% stops, WTI 10x allows 4%", async () => {
    const t = tool(fakeClient(), false, "open_bracket");
    await expect(t({ ...gold, stop: 3910 })).rejects.toThrow("too close to the estimated liquidation price 3900.00"); // 2.25% away; 20x liquidates at 2.5% (limit 2%)
    await t({ ...gold, stop: 3925 });
    await expect(t({ asset: "xyz:CL", side: "long", quantity: 1, stop: 57, take_profit: 65, reason: "t" })).rejects.toThrow("at 10x"); // 5% away
    await t({ asset: "xyz:CL", side: "long", quantity: 1, stop: 58, take_profit: 65, reason: "t" }); // 3.3%
  });
  test("quantity ticks follow the registry (BRENT 2 decimals) and the asset enum is the registry", async () => {
    await expect(tool(fakeClient(), false, "open_bracket")({ asset: "xyz:BRENTOIL", side: "long", quantity: 1.005, stop: 63.5, take_profit: 70, reason: "t" })).rejects.toThrow("at most 2 decimals");
    await expect(tool(fakeClient(), false, "open_bracket")({ ...gold, asset: "xyz:NATGAS" })).rejects.toThrow("asset must be one of");
  });
  test("entry notional is capped at the smaller of our cap and the market's", async () => {
    await expect(tool(fakeClient(), false, "open_bracket")({ ...gold, quantity: 160, stop: 3950 })).rejects.toThrow("exceeds cap 600000"); // 640k
  });
  test("set_leverage is bounded by the market's maximum", async () => {
    const run = tool(fakeClient(), false, "set_leverage");
    await expect(run({ asset: "xyz:CL", leverage: 11, reason: "t" })).rejects.toThrow("1 to 10 for WTI");
    await expect(run({ asset: "xyz:GOLD", leverage: 21, reason: "t" })).rejects.toThrow("1 to 20 for GOLD");
    await run({ asset: "xyz:GOLD", leverage: 20, reason: "t" });
    await run({ asset: "xyz:SP500", leverage: 40, reason: "t" });
    expect(sent.map((s) => [s.args.asset, s.args.leverage])).toEqual([["xyz:GOLD", 20], ["xyz:SP500", 40]]);
  });
});

describe("per-market leverage and position caps", () => {
  const gold = { asset: "xyz:GOLD", side: "long", quantity: 1, stop: 3950, take_profit: 4200, reason: "t" }; // mid 4000
  const withLev = (g: number) => levs().map((l) => (l.asset === "xyz:GOLD" ? { ...l, leverage: g } : l));
  const run = (client: DeskClient, target?: number) => {
    const t = makeTools({ client, dry: () => false, paused: () => false, journal: () => {}, thesisFile, target: target === undefined ? undefined : () => target }).find((x) => x.name === "open_bracket")!;
    return (i: object) => t.run(i);
  };
  test("an asset at 1x is refused while the target is higher, and the model is told to call set_leverage", async () => {
    await expect(run(fakeClient(state(), withLev(1)), 40)(gold)).rejects.toThrow("GOLD leverage is 1x, below its target 20x: call set_leverage first");
    await expect(run(fakeClient(state(), withLev(19)), 40)(gold)).rejects.toThrow("below its target 20x");
    expect(sent).toEqual([]);
  });
  test("the target is capped by the market's maximum, and met or exceeded leverage passes", async () => {
    await run(fakeClient(state(), withLev(20)), 40)(gold); // target min(40, 20) = 20
    await run(fakeClient(state(), withLev(10)), 10)(gold); // a lower target is the bar
    await run(fakeClient(state(), withLev(20)), 10)(gold); // above target but within the max
    expect(sent).toHaveLength(3);
  });
  test("leverage above the market's maximum is refused", async () => {
    await expect(run(fakeClient(state(), withLev(25)), 10)(gold)).rejects.toThrow("GOLD leverage is 25x, above its 20x maximum");
    expect(sent).toEqual([]);
  });
  test("the market cap counts open positions and resting entries together with the new order", async () => {
    const pos = (qty: string) => ({ positionId: "p", asset: "xyz:SP500", positionSide: "long" as const, quantity: qty, entryPrice: "6900", unrealizedPnl: "0" });
    const sp = { asset: "xyz:SP500", side: "long", quantity: 50, stop: 6950, take_profit: 7200, reason: "t" }; // 350k on its own
    await expect(run(fakeClient({ ...state(), positions: [pos("100")] }))(sp)).rejects.toThrow("over the tournament cap 1000000"); // 700k + 350k
    const entry = { orderId: "e1", asset: "xyz:SP500", type: "limit", side: "buy", positionSide: "long", status: "open", quantity: "100", price: "7000", reduceOnly: false };
    await expect(run(fakeClient({ ...state(), orders: [entry] }))(sp)).rejects.toThrow("over the tournament cap");
    await run(fakeClient({ ...state(), orders: [{ ...entry, reduceOnly: true }] }))(sp); // a reduce-only leg adds nothing
    await run(fakeClient({ ...state(), positions: [pos("90")] }))({ ...sp, quantity: 50 }); // 630k + 350k = 980k fits
    expect(sent).toHaveLength(2);
  });
});

describe("breakeven", () => {
  const withStore = (client: DeskClient, name: string, dry = false, paused = false) => {
    const store = createBreakevenStore(null);
    const t = makeTools({ client, dry: () => dry, paused: () => paused, journal: (l) => journal.push(l), thesisFile, breakeven: store }).find((x) => x.name === name)!;
    return { store, run: (i: object) => t.run(i) };
  };
  const long = { ...bracket, stop: 6950, take_profit: 7200, breakeven_at: 7050 }; // mid 7000
  test("open_bracket stores the plan per asset and side once the order is really sent", async () => {
    const t = withStore(fakeClient(), "open_bracket");
    await t.run(long);
    expect(t.store.all()).toEqual({ "xyz:SP500 long": { at: 7050, armed: false } });
    const s = withStore(fakeClient(), "open_bracket");
    await s.run({ ...long, side: "short", stop: 7050, take_profit: 6800, breakeven_at: 6950 });
    expect(s.store.all()).toEqual({ "xyz:SP500 short": { at: 6950, armed: false } });
  });
  test("a dry run or a paused agent stores nothing", async () => {
    const d = withStore(fakeClient(), "open_bracket", true);
    expect(await d.run(long)).toStartWith("DRY_RUN");
    const p = withStore(fakeClient(), "open_bracket", false, true);
    expect(await p.run(long)).toStartWith("PAUSED");
    expect(d.store.all()).toEqual({});
    expect(p.store.all()).toEqual({});
  });
  test("the price must lie between the entry and the take profit, on the profit side", async () => {
    const t = withStore(fakeClient(), "open_bracket");
    await expect(t.run({ ...long, breakeven_at: 6990 })).rejects.toThrow("above the entry");
    await expect(t.run({ ...long, breakeven_at: 7200 })).rejects.toThrow("before the take profit");
    await expect(t.run({ ...long, side: "short", stop: 7050, take_profit: 6800, breakeven_at: 7010 })).rejects.toThrow("below the entry");
    expect(sent).toEqual([]);
  });
  test("set_breakeven arms an existing position on its own side, replaces an earlier plan, and works without sending orders", async () => {
    const pos = { positionId: "p", asset: "xyz:SP500", positionSide: "short" as const, quantity: "1", entryPrice: "7100", unrealizedPnl: "0" };
    const t = withStore(fakeClient({ ...state(), positions: [pos] }), "set_breakeven", true);
    await t.run({ asset: "xyz:SP500", price: 6950, reason: "t" });
    expect(t.store.all()).toEqual({ "xyz:SP500 short": { at: 6950, armed: false } });
    expect(sent).toEqual([]);
    await t.run({ asset: "xyz:SP500", price: 6900, reason: "t" });
    expect(t.store.all()["xyz:SP500 short"]!.at).toBe(6900);
  });
  test("set_breakeven refuses without a position, on the wrong side, or when the price already crossed", async () => {
    const pos = { positionId: "p", asset: "xyz:SP500", positionSide: "long" as const, quantity: "1", entryPrice: "6900", unrealizedPnl: "0" };
    await expect(withStore(fakeClient(), "set_breakeven").run({ asset: "xyz:SP500", price: 7050, reason: "t" })).rejects.toThrow("no open position");
    const t = withStore(fakeClient({ ...state(), positions: [pos] }), "set_breakeven"); // mid 7000
    await expect(t.run({ asset: "xyz:SP500", price: 6850, reason: "t" })).rejects.toThrow("above the entry");
    await expect(t.run({ asset: "xyz:SP500", price: 6950, reason: "t" })).rejects.toThrow("already crossed");
    expect(t.store.all()).toEqual({});
  });
});

describe("other guards", () => {
  test("stop_market without a trigger, or on the wrong side, is rejected", async () => {
    const run = tool(fakeClient(), false, "reduce_position");
    const a = { position_id: "p", asset: "xyz:SP500", position_side: "long", quantity: 1, order_type: "stop_market", reason: "t" };
    await expect(run(a)).rejects.toThrow("trigger_price required");
    await expect(run({ ...a, trigger_price: 7100 })).rejects.toThrow("below the mid");
    await run({ ...a, trigger_price: 6900 });
    expect(sent).toHaveLength(1);
  });
  test("move_stop rejects a trigger on the wrong side of the mid", async () => {
    await expect(tool(fakeClient(), false, "move_stop")({ position_id: "p", asset: "xyz:SP500", position_side: "short", quantity: 1, trigger_price: 6900, reason: "t" })).rejects.toThrow("above the mid");
  });
  test("get_candles rejects an asset outside the allowlist before any request", async () => {
    await expect(tool(fakeClient(), false, "get_candles")({ asset: "BTC" })).rejects.toThrow("asset must be one of");
    expect(fetched).toEqual([]);
  });
});

describe("DRY_RUN", () => {
  const calls: [string, object][] = [
    ["open_bracket", bracket],
    ["reduce_position", { position_id: "p", asset: "xyz:SP500", position_side: "long", quantity: 1, order_type: "market", reason: "t" }],
    ["move_stop", { position_id: "p", asset: "xyz:SP500", position_side: "long", quantity: 1, trigger_price: 6900, reason: "t" }],
    ["close_position", { position_id: "p", asset: "xyz:SP500", position_side: "long", quantity: 1, reason: "t" }],
    ["cancel_order", { order_id: "o1", reason: "t" }],
    ["set_leverage", { asset: "xyz:SP500", leverage: 20, reason: "t" }],
  ];
  test.each(calls)("%s logs instead of sending", async (name, input) => {
    const out = await tool(fakeClient(), true, name)(input);
    expect(out).toStartWith("DRY_RUN: not sent");
    expect(sent).toEqual([]);
    expect(fetched).toEqual([]);
    expect(journal[0]).toStartWith("DRY would:");
  });
  test("with the real client only login and state are fetched, never a mutating endpoint", async () => {
    const paths: string[] = [];
    globalThis.fetch = (async (url: any) => {
      const p = new URL(String(url)).pathname;
      paths.push(p);
      return p === "/api/login"
        ? new Response("{}", { headers: { "set-cookie": "__Host-session=x; Path=/" } })
        : Response.json(p === "/api/leverage" ? levs() : state());
    }) as unknown as typeof fetch;
    const client = createClient({ baseUrl: "https://desk.test", password: "pw" });
    for (const [name, input] of calls) await tool(client, true, name)(input);
    expect(paths.filter((p) => p !== "/api/login" && p !== "/api/state" && p !== "/api/leverage")).toEqual([]);
  });
  test("write_journal still writes", async () => {
    expect(await tool(fakeClient(), true, "write_journal")({ note: "hold" })).toBe("ok");
    expect(journal).toEqual(["hold"]);
  });
});

describe("update_thesis", () => {
  const run = (dry: boolean) => tool(fakeClient(), dry, "update_thesis")({ thesis_markdown: "## Thesis\nBullish now\n", reason: "CPI hot" });
  test("overwrites the file and journals the reason", async () => {
    expect(await run(false)).toBe("ok");
    expect(readFileSync(thesisFile, "utf8")).toBe("## Thesis\nBullish now\n");
    expect(journal).toEqual(["THESIS UPDATE: CPI hot"]);
    expect(sent).toEqual([]);
  });
  test("under DRY_RUN it writes the local file but sends nothing to the desk", async () => {
    await run(true);
    expect(existsSync(thesisFile)).toBe(true);
    expect(sent).toEqual([]);
    expect(fetched).toEqual([]);
  });
});

describe("paused", () => {
  test("every mutating tool refuses to send, even when not dry, and says so", async () => {
    const calls: [string, object][] = [
      ["open_bracket", bracket],
      ["reduce_position", { position_id: "p1", asset: "xyz:SP500", position_side: "long", quantity: 1, order_type: "market", reason: "t" }],
      ["move_stop", { position_id: "p1", asset: "xyz:SP500", position_side: "long", quantity: 1, trigger_price: 6900, reason: "t" }],
      ["close_position", { position_id: "p1", asset: "xyz:SP500", position_side: "long", quantity: 1, reason: "t" }],
      ["cancel_order", { order_id: "o1", reason: "t" }],
      ["set_leverage", { asset: "xyz:SP500", leverage: 20, reason: "t" }],
    ];
    for (const [name, input] of calls) {
      expect(await tool(fakeClient(), false, name, true)(input)).toStartWith("PAUSED");
    }
    expect(sent).toEqual([]);
    expect(journal.filter((l) => l.startsWith("PAUSED, not sent"))).toHaveLength(calls.length);
  });
  test("the same call goes through when not paused", async () => {
    await tool(fakeClient(), false, "cancel_order")({ order_id: "o1", reason: "t" });
    expect(sent).toHaveLength(1);
  });
});
