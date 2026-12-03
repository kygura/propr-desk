import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, createClient, type DeskClient, type State } from "../../client/src/index";
import type { Candle } from "../../backend/src/candles";
import type { EventRec } from "./events";
import type { EntryRecord } from "../../backend/src/schema";
import { createBreakevenStore } from "./breakeven";
import { marginQty } from "./confidence";
import { makeTools, MAX_ENTRY_NOTIONAL } from "./tools";
import { chasePrice, createChaseStore, type ChaseStore } from "./chase";
import { createDutyRun, type Duty } from "./vol";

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

const LIVE_ACCOUNT = { balance: "31833.76", isolatedPositionMargin: "17257.44", isolatedOrderMargin: "3962.50", totalUnrealizedPnl: "-306.15", marginBalance: "48785.05", availableBalance: "27871.25", totalInitialMargin: "21219.94" };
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
  return { state: async () => s, leverage: async () => (levReads++, lev), setLeverage: async (args: any) => { const e = lev.find((l) => l.asset === args.asset); if (e) e.leverage = args.leverage; return rec("setLeverage")(args); }, bracket: rec("bracket"), reduce: rec("reduce"), moveStop: rec("moveStop"), close: rec("close"), cancel: rec("cancel") } as DeskClient;
}

const tool = (client: DeskClient, dry: boolean, name: string, paused = false) => {
  const t = makeTools({ client, dry: () => dry, paused: () => paused, journal: (l) => journal.push(l), thesisFile }).find((x) => x.name === name)!;
  return (input: object) => t.run(input);
};
const bracket = { asset: "xyz:SP500", side: "long", quantity: 1, stop: 6950, take_profit: 7200, reason: "t" };
/** Grounds that code verifies with no rules: a level the thesis file names, which the mid has crossed (a long below 7100, a short above 6900; mid 7000). */
const thesisLevels = () => writeFileSync(thesisFile, "## Levels\n| | SP500 |\n|-|-|\n| R | 7100 |\n| S | 6900 |\n");
const longHit = { kind: "invalidation_hit", level: 7100 }, shortHit = { kind: "invalidation_hit", level: 6900 };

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
    await expect(tool(full, false, "open_bracket")({ ...bracket, quantity: 80 })).rejects.toThrow("over 80% of equity");
  });
  test("the margin cap is 80% of equity (marginBalance), not of the wallet balance that lost the isolated margin", async () => {
    // wallet 31.8k, equity 48.8k, 21.2k margin used: a cap on the wallet (25.5k) would refuse +10k margin, the cap on equity (39.0k) allows it
    const live = fakeClient({ ...state(), account: { ...LIVE_ACCOUNT } });
    await tool(live, false, "open_bracket")({ ...bracket, quantity: 57, leverage: 40 }); // 57 x 7000 / 40 = 9975 of margin: 31.2k in all
    expect(sent).toHaveLength(1);
    const fuller = fakeClient({ ...state(), account: { ...LIVE_ACCOUNT, totalInitialMargin: "30000" } }); // 30k used: +9975 = 40.0k > 39.0k
    await expect(tool(fuller, false, "open_bracket")({ ...bracket, quantity: 57, leverage: 40 })).rejects.toThrow("over 80% of equity");
    const gs = await tool(live, false, "get_state")({});
    expect(gs).toContain("equity (marginBalance) 48785.05");
    expect(gs).toContain("wallet 31833.76 (after isolated margin: NOT the account size)");
  });
  test("a valid order reaches the client with snake_case mapped and the reason as note", async () => {
    await tool(fakeClient(), false, "open_bracket")({ ...bracket, entry_price: 7010 });
    expect(sent).toEqual([{ tool: "bracket", args: { asset: "xyz:SP500", side: "long", quantity: 1, stop: 6950, takeProfit: 7200, entryPrice: 7010, note: "t" } }]);
  });
});

/** A desk that behaves like Propr: leverage changes only while no order rests on the asset, and cancelling an entry takes its legs with it. */
const world = (o: { orders?: any[]; positions?: any[]; fillOnCancel?: boolean; failSet?: boolean; failBracketAt?: number } = {}) => {
  const lv = levs().map((x) => ({ ...x })), st = { ...state(), orders: [...(o.orders ?? [])], positions: [...(o.positions ?? [])] };
  const client = {
    state: async () => ({ ...st, orders: [...st.orders], positions: [...st.positions] }),
    leverage: async () => lv,
    cancel: async (a: any) => {
      sent.push({ tool: "cancel", args: a });
      const gone = st.orders.find((x) => x.orderId === a.orderId);
      if (!gone) throw new Error("order_status_invalid");
      st.orders = st.orders.filter((x) => x.orderId !== a.orderId && !(gone.type === "limit" && x.reduceOnly === true && x.orderGroupId === gone.orderGroupId));
      if (o.fillOnCancel) st.positions = [{ positionId: "p9", asset: gone.asset, positionSide: "short", quantity: "5", entryPrice: "7424.9", unrealizedPnl: "0" }];
      return { ok: true as const, orderIds: [], notify: "queued" as const };
    },
    setLeverage: async (a: any) => {
      sent.push({ tool: "setLeverage", args: a });
      if (o.failSet) throw new Error("HTTP 500 boom");
      if (st.orders.some((x) => x.asset === a.asset)) throw new Error("margin_config_has_open_orders 13307");
      lv.find((x) => x.asset === a.asset)!.leverage = a.leverage;
      return { ok: true as const, orderIds: [], notify: "queued" as const };
    },
    bracket: async (a: any) => { if (o.failBracketAt !== undefined && sent.filter((x) => x.tool === "bracket").length === o.failBracketAt) throw new Error("rejected"); sent.push({ tool: "bracket", args: a }); return { ok: true as const, orderIds: ["n1"], notify: "queued" as const }; },
    reduce: async (a: any) => { sent.push({ tool: "reduce", args: a }); return { ok: true as const, orderIds: ["r1"], notify: "queued" as const }; },
  } as unknown as DeskClient;
  return { client, st, lv };
};
const leg = (id: string, type: string, trig: string) => ({ orderId: id, asset: "xyz:SP500", type, side: "buy", positionSide: "long", status: "open", quantity: "66.435", triggerPrice: trig, reduceOnly: true, orderGroupId: "g1" }); // Propr labels a short's exit legs "long"
const shortBracket = () => [
  { orderId: "e1", asset: "xyz:SP500", type: "limit", side: "sell", positionSide: "short", status: "open", quantity: "66.435", price: "7424.9", reduceOnly: false, orderGroupId: "g1" },
  leg("s1", "stop_market", "7506.5"), leg("t1", "take_profit_market", "6900"),
];

describe("the agent chooses each trade's leverage", () => {
  const long = { ...bracket, stop: 6950 }; // 0.71% from the mid 7000: the stop passes up to 56x, so SP500's own maximum (40x) is the default
  const at = (l: number) => levs().map((x) => (x.asset === "xyz:SP500" ? { ...x, leverage: l } : x));
  const setLevs = () => sent.filter((x) => x.tool === "setLeverage").map((x) => x.args.leverage);
  test("the default is the highest leverage whose stop passes the liquidation buffer, capped by the market", async () => {
    await tool(fakeClient(state(), at(5)), false, "open_bracket")({ ...long, stop: 6900 }); // 1.43% away: 27x passes (0.4 / 27 = 1.48%), 28x does not (1.43%)
    expect(setLevs()).toEqual([27]);
    expect(sent.map((x) => x.tool)).toEqual(["setLeverage", "bracket"]); // set BEFORE the bracket
    sent.length = 0;
    await tool(fakeClient(state(), at(5)), false, "open_bracket")(long);
    expect(setLevs()).toEqual([40]); // 56x would pass but SP500 stops at 40x
  });
  test("an explicit leverage is honoured, and the margin check uses it", async () => {
    await tool(fakeClient(state(), at(40)), false, "open_bracket")({ ...long, leverage: 12 });
    expect(setLevs()).toEqual([12]);
    sent.length = 0;
    // 10k used + 12 * 7000 = 84k notional: 2.1k margin more at 40x, 7k at 12x; with 35k used the 12x order breaches the 40k cap
    await expect(tool(fakeClient(state({ totalInitialMargin: "35000" }), at(40)), false, "open_bracket")({ ...long, quantity: 12, leverage: 12 })).rejects.toThrow("at 12x leverage");
    await expect(tool(fakeClient(), false, "open_bracket")({ ...long, leverage: 41 })).rejects.toThrow("1 to 40");
  });
  test("no leverage fits a stop that is too far: refused with the reason, nothing sent", async () => {
    await expect(tool(fakeClient(), false, "open_bracket")({ ...long, stop: 4000, take_profit: 9000 })).rejects.toThrow("no leverage from 1x to 40x");
    expect(sent).toEqual([]);
  });
  const setLev = (w: ReturnType<typeof world>, dry = false, paused = false) => tool(w.client, dry, "set_leverage", paused);

  test("set_leverage under resting entries is one sequence: cancel, verify clear, set, verify, re-place identically with the upkeep flag", async () => {
    const w = world({ orders: shortBracket() });
    const out = await setLev(w)({ asset: "xyz:SP500", leverage: 32, reason: "more room" });
    expect(sent.map((x) => x.tool === "setLeverage" ? `lev ${x.args.leverage}` : x.tool === "cancel" ? `cancel ${x.args.orderId}` : x.tool)).toEqual(["cancel e1", "cancel s1", "cancel t1", "lev 32", "bracket"]); // the legs were already gone: tolerated
    expect(sent.at(-1)!.args).toMatchObject({ asset: "xyz:SP500", side: "short", quantity: 66.435, entryPrice: 7424.9, stop: 7506.5, takeProfit: 6900, upkeep: true });
    expect(w.lv.find((x) => x.asset === "xyz:SP500")!.leverage).toBe(32);
    expect(out).toContain("40x -> 32x");
    expect(journal.some((l) => l.includes("RELEVER SP500: re-placed short 66.435 @ 7424.9"))).toBe(true);
  });
  test("set_leverage checks the liquidation buffer first: a higher leverage that would put a stop outside it is refused with the highest that works, nothing cancelled", async () => {
    const w = world({ orders: shortBracket() });
    w.lv.find((x) => x.asset === "xyz:SP500")!.leverage = 32;
    await expect(setLev(w)({ asset: "xyz:SP500", leverage: 40, reason: "t" })).rejects.toThrow("the highest leverage that keeps every stop inside it is 36x");
    expect(sent).toEqual([]);
    await setLev(w)({ asset: "xyz:SP500", leverage: 36, reason: "t" }); // exactly the highest that passes
    expect(sent.some((x) => x.tool === "setLeverage" && x.args.leverage === 36)).toBe(true);
  });
  test("leverage is fixed once a position is open: set_leverage refuses up front, even with resting entries, and nothing is touched", async () => {
    const pos = { positionId: "p", asset: "xyz:SP500", positionSide: "long" as const, quantity: "1", entryPrice: "7000", unrealizedPnl: "0" };
    await expect(setLev(world({ orders: shortBracket(), positions: [pos] }))({ asset: "xyz:SP500", leverage: 30, reason: "t" })).rejects.toThrow("leverage is fixed once a position is open (Propr rejects changes while its stop rests); manage it with the stop or size");
    await expect(setLev(world({ positions: [pos] }))({ asset: "xyz:SP500", leverage: 30, reason: "t" })).rejects.toThrow("leverage is fixed once a position is open");
    const other = { orderId: "x", asset: "xyz:SP500", type: "limit", side: "buy", positionSide: "long", status: "open", quantity: "1", price: "6000", reduceOnly: false };
    await expect(setLev(world({ orders: [...shortBracket(), other] }))({ asset: "xyz:SP500", leverage: 30, reason: "t" })).rejects.toThrow("resting entries and also other orders");
    expect(sent).toEqual([]);
  });
  test("a fill while cancelling aborts: leverage untouched, the legs Propr dropped are replaced by an emergency stop, and the cancelled brackets are named", async () => {
    const w = world({ orders: shortBracket(), fillOnCancel: true });
    await expect(setLev(w)({ asset: "xyz:SP500", leverage: 30, reason: "t" })).rejects.toThrow("nothing else to re-place (what is gone filled or rests)"); // the only bracket filled: not "not placed"
    expect(sent.map((x) => x.tool)).toEqual(["cancel", "reduce"]); // no leverage change, no legs cancelled
    expect(journal.some((l) => l.startsWith("RELEVER ABORTED") && l.includes("NOT re-placed: none (it filled)"))).toBe(true);
    expect(sent[1]!.args).toMatchObject({ positionId: "p9", asset: "xyz:SP500", positionSide: "short", quantity: 5, type: "stop_market", triggerPrice: 7506.5 });
    expect(journal.some((l) => l.startsWith("RELEVER ABORTED") && l.includes("emergency stop 7506.5 placed"))).toBe(true);
  });
  test("a failure after the cancel names the exact brackets so they can be re-placed", async () => {
    const w = world({ orders: shortBracket(), failSet: true });
    await expect(setLev(w)({ asset: "xyz:SP500", leverage: 30, reason: "t" })).rejects.toThrow("short 66.435 @ 7424.9 SL 7506.5 TP 6900");
    expect(journal.some((l) => l.startsWith("RELEVER FAILED"))).toBe(true);
  });
  test("with no resting entries it is a plain change, and an unchanged value is a no-op", async () => {
    await setLev(world())({ asset: "xyz:SP500", leverage: 20, reason: "t" });
    expect(sent.map((x) => x.tool)).toEqual(["setLeverage"]);
    expect(await setLev(world())({ asset: "xyz:SP500", leverage: 40, reason: "t" })).toContain("already at 40x");
  });
  test("a failure after the cancel hands over only the brackets that were NOT re-placed", async () => {
    const second = shortBracket().map((o) => ({ ...o, orderId: o.orderId + "b", orderGroupId: "g1b", ...(o.type === "limit" ? { price: "7400" } : {}), ...(o.type === "stop_market" ? { triggerPrice: "7480" } : {}) }));
    const w = world({ orders: [...shortBracket(), ...second], failBracketAt: 1 }); // the second bracket() call is refused
    let msg = "";
    try { await setLev(w)({ asset: "xyz:SP500", leverage: 30, reason: "t" }); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain("short 66.435 @ 7400 SL 7480 TP 6900"); // the one not placed
    expect(msg).not.toContain("@ 7424.9"); // the one that was
  });
  test("leverage is a REQUIRED input of open_bracket, and a refusal names the highest leverage that passes the stop", async () => {
    const t = makeTools({ client: fakeClient(), dry: () => false, paused: () => false, journal: () => {}, thesisFile }).find((x) => x.name === "open_bracket")!;
    const input = { asset: "xyz:SP500", side: "long", quantity: 1, stop: 6900, take_profit: 7200, level: 6900, level_source: "thesis", confidence: { level: "", catalyst: "", htf: "", narrative: "", rr: "" }, reason: "t" };
    expect(t.inputSchema.safeParse(input).success).toBe(false);
    expect(t.inputSchema.safeParse({ ...input, leverage: 20 }).success).toBe(true);
    await expect(t.run({ ...input, leverage: 40 })).rejects.toThrow("the highest leverage that passes for this stop is 27x"); // 1.43% away
    expect(sent).toEqual([]);
  });
  test("with a position open the leverage is fixed: the current one is used if the stop passes it, else the entry is refused", async () => {
    const pos = { positionId: "p", asset: "xyz:SP500", positionSide: "long" as const, quantity: "1", entryPrice: "7000", unrealizedPnl: "0" };
    const w = world({ positions: [pos], orders: [{ ...leg("ps", "stop_market", "6950"), side: "sell", orderGroupId: null }] });
    w.lv.find((x) => x.asset === "xyz:SP500")!.leverage = 20;
    await tool(w.client, false, "open_bracket")({ ...bracket, stop: 6900, leverage: 30, reason: "t" }); // 30x asked, 20x it has: the stop passes up to 27x
    expect(sent.map((x) => x.tool)).toEqual(["bracket"]);
    expect(journal.some((l) => l.includes("OPEN long xyz:SP500") && l.includes(" 20x "))).toBe(true);
    sent.length = 0;
    const loose = world({ positions: [pos], orders: [{ ...leg("ps", "stop_market", "6950"), side: "sell", orderGroupId: null }] }); // SP500 at 40x: a stop 100 away does not pass
    await expect(tool(loose.client, false, "open_bracket")({ ...bracket, stop: 6900, leverage: 25, reason: "t" })).rejects.toThrow("has a position, so its leverage stays 40x");
    expect(sent).toEqual([]);
  });
  test("every check that can refuse runs BEFORE any live change: a margin refusal cancels and sets nothing", async () => {
    const w = world({ orders: shortBracket() });
    w.st.account.totalInitialMargin = "39900"; // the cap is 40k
    await expect(tool(w.client, false, "open_bracket")({ ...bracket, quantity: 50, stop: 6900, entry_price: 6995, leverage: 27, reason: "t" })).rejects.toThrow("over 80% of equity");
    expect(sent).toEqual([]);
    await expect(tool(w.client, false, "open_bracket")({ ...bracket, stop: 6900, entry_price: 6995, leverage: 41, reason: "t" })).rejects.toThrow("1 to 40");
    expect(sent).toEqual([]);
  });
  test("set_leverage in dry run or paused sends nothing", async () => {
    await setLev(world({ orders: shortBracket() }), true)({ asset: "xyz:SP500", leverage: 30, reason: "t" });
    await setLev(world({ orders: shortBracket() }), false, true)({ asset: "xyz:SP500", leverage: 30, reason: "t" });
    await setLev(world(), true)({ asset: "xyz:SP500", leverage: 30, reason: "t" });
    expect(sent).toEqual([]);
  });
  test("open_bracket on an asset with resting entries and a different leverage: they are re-placed at the new leverage first, then the new bracket goes in", async () => {
    const w = world({ orders: shortBracket() });
    // a long limit below the mid with a close stop: the best leverage is the asset's 40x; the resting short's stop passes only up to 36x, so the default is 36x
    await tool(w.client, false, "open_bracket")({ ...bracket, stop: 6990, take_profit: 7200, entry_price: 6995, reason: "t" });
    expect(sent.map((x) => x.tool === "setLeverage" ? `lev ${x.args.leverage}` : x.tool)).toEqual(["cancel", "cancel", "cancel", "lev 36", "bracket", "bracket"]);
    expect(sent[4]!.args).toMatchObject({ side: "short", upkeep: true, entryPrice: 7424.9 }); // the old one, identical
    expect(sent[5]!.args).toMatchObject({ side: "long", entryPrice: 6995 }); // the new one
    expect(sent[5]!.args.upkeep).toBeUndefined();
  });
  test("dry run and pause do not change the leverage; the journal line names the leverage used", async () => {
    await tool(fakeClient(state(), at(5)), true, "open_bracket")(long);
    await tool(fakeClient(state(), at(5)), false, "open_bracket", true)(long);
    expect(sent).toEqual([]);
    expect(journal.some((l) => l.includes("DRY would: OPEN long xyz:SP500 qty=1 40x"))).toBe(true);
  });
});

describe("leverage", () => {
  const long = { ...bracket, stop: 6950 }; // 0.71% stop distance: inside the liquidation at 40x (1.25%)
  test("the margin check uses the desk's leverage, not a constant", async () => {
    // 10k used + 12 * 7000 = 84k notional: 12.1k margin at 40x passes the 40k cap, 52k at 2x does not
    await expect(tool(fakeClient(state(), levs(2)), false, "open_bracket")({ ...long, quantity: 12, leverage: 2 })).rejects.toThrow("at 2x leverage");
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
  test("leverage changed behind the agent's back is re-read: the entry is sized and guarded at what the desk reports", async () => {
    let lev = levs(10);
    const client = { ...fakeClient(), leverage: async () => lev, setLeverage: async (a: any) => { lev = lev.map((l) => (l.asset === a.asset ? { ...l, leverage: a.leverage } : l)); return { ok: true as const, orderIds: [], notify: "queued" as const }; } } as unknown as DeskClient;
    const t = makeTools({ client, dry: () => false, paused: () => false, journal: () => {}, thesisFile });
    const run = (i: object) => t.find((x) => x.name === "open_bracket")!.run(i);
    await run({ ...long, stop: 6800, leverage: 10 }); // 10x is what the desk has: liquidation 6650, so 6800 is fine
    lev = levs(40); // the desk is raised to 40x before the next call
    await expect(run({ ...long, stop: 6800, leverage: 40 })).rejects.toThrow("too close");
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
    const x40 = { leverage: 40 };
    await expect(tool(fakeClient(), false, "open_bracket")({ ...long, ...x40, stop: 6920 })).rejects.toThrow("too close to the estimated liquidation price 6912.50");
    await tool(fakeClient(), false, "open_bracket")({ ...long, ...x40, stop: 6935 });
    await expect(tool(fakeClient(), false, "open_bracket")({ ...long, ...x40, side: "short", stop: 7080, take_profit: 6800 })).rejects.toThrow("too close to the estimated liquidation price 7087.50");
    await tool(fakeClient(), false, "open_bracket")({ ...long, ...x40, side: "short", stop: 7065, take_profit: 6800 });
    expect(sent).toHaveLength(2);
  });
  test("a market entry is checked against the current mid", async () => {
    // mid 7000, no entry_price: same limits as an entry at 7000
    await expect(tool(fakeClient(), false, "open_bracket")({ ...long, leverage: 40, stop: 6925 })).rejects.toThrow("too close");
    // a limit entry at 7100 moves the limit with it: 7100 - 70.. = 7010 is the floor
    await expect(tool(fakeClient(), false, "open_bracket")({ ...long, leverage: 40, entry_price: 7100, stop: 7000, take_profit: 7300 })).rejects.toThrow("too close");
  });
  test("lower leverage widens the room for the stop", async () => {
    await tool(fakeClient(state(), levs(10)), false, "open_bracket")({ ...long, stop: 6900, leverage: 10 });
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
  test("allowed without a position, for entries (with grounds), for the other asset and for unknown ids", async () => {
    thesisLevels();
    await tool(withOrders([stop], []), false, "cancel_order")({ order_id: "s1", reason: "t" });
    await tool(withOrders([entry], [pos]), false, "cancel_order")({ order_id: "e1", grounds: longHit, reason: "t" });
    await tool(withOrders([{ ...stop, asset: "xyz:XYZ100" }], [pos]), false, "cancel_order")({ order_id: "s1", reason: "t" });
    await tool(withOrders([], [pos]), false, "cancel_order")({ order_id: "gone", reason: "t" });
    expect(sent).toHaveLength(4);
  });
});

describe("cancelling a resting entry needs grounds", () => {
  const entry = { orderId: "e1", asset: "xyz:SP500", type: "limit", side: "buy", positionSide: "long", status: "open", quantity: "1", price: "6990", reduceOnly: false };
  const stop = { orderId: "s1", asset: "xyz:SP500", type: "stop_market", side: "sell", positionSide: "long", status: "open", quantity: "1", reduceOnly: true };
  const rules = (over: { maxEntryDistancePct?: number; rungOf?: (id: string) => number | null; digest?: string | null } = {}) => ({
    cfg: () => ({ minEntryOffsetPct: 0.1, levelTolerancePct: 0.15, minStopAtr: 0.5, minRR: 2, maxNewEntriesPerDay: 3, reentryCooldownMin: 120, minConfidence: 0, catalystHorizonH: 24, confidenceSize: { 3: 60, 4: 80, 5: 100 }, maxEntryDistancePct: over.maxEntryDistancePct }),
    blackout: () => null, events: () => [], entriesToday: () => 0, reserveEntry: () => true, releaseEntry: () => {}, lastStopoutAt: () => null, digest: () => over.digest ?? null, logEntry: () => {},
    rungs: { of: (id: string) => over.rungOf?.(id) ?? null, record: () => {} },
  });
  /** The cancel tool on a book with `orders`; `review` is the fake reviewer (absent = none), `asked` collects what it was shown. */
  const cancel = (orders: any[], o: { review?: (input: string) => Promise<string>; paused?: boolean; dry?: boolean; rules?: ReturnType<typeof rules> } = {}) => {
    const asked: string[] = [];
    const t = makeTools({ client: fakeClient({ ...state(), orders }), dry: () => o.dry ?? false, paused: () => o.paused ?? false, journal: (l) => journal.push(l), thesisFile, rules: o.rules ?? rules({ maxEntryDistancePct: 1 }), reviewCancel: o.review && (async (i) => (asked.push(i), o.review!(i))) }).find((x) => x.name === "cancel_order")!;
    return { asked, run: (a: object) => t.run({ order_id: "e1", reason: "t", ...a }) };
  };
  const reply = (verdict: string, objection = "") => async () => JSON.stringify({ verdict, objection });
  beforeEach(thesisLevels);

  test("stale_distance that code verifies cancels the entry without the reviewer", async () => {
    const c = cancel([entry], { rules: rules({ maxEntryDistancePct: 0.1 }), review: reply("invalid") }); // 0.143% from the mid
    expect(JSON.parse(await c.run({ grounds: { kind: "stale_distance" } })).ok).toBe(true);
    expect(sent.map((x) => x.tool)).toEqual(["cancel"]);
    expect(c.asked).toEqual([]);
    expect(journal.some((l) => l.startsWith("CANCEL GROUNDS verified: stale_distance"))).toBe(true);
  });
  test("unverified grounds the reviewer calls invalid are refused with its objection: the order stays", async () => {
    const c = cancel([entry], { review: reply("invalid", "name the level that was crossed") });
    await expect(c.run({ grounds: { kind: "other", text: "cleaning up" } })).rejects.toThrow("cancel refused, the order stays: name the level that was crossed");
    expect(sent).toEqual([]);
    expect(c.asked).toHaveLength(1);
    expect(c.asked[0]).toContain("xyz:SP500 long resting entry at 6990");
    expect(c.asked[0]).toContain("cleaning up");
    expect(journal.at(-1)).toStartWith("CANCEL REFUSED xyz:SP500 long @6990: name the level that was crossed");
  });
  test("a stale_distance claim that is false goes to the reviewer too", async () => {
    const c = cancel([entry], { rules: rules({ maxEntryDistancePct: 1 }), review: reply("invalid", "it is 0.14% away") });
    await expect(c.run({ grounds: { kind: "stale_distance" } })).rejects.toThrow("it is 0.14% away");
    expect(sent).toEqual([]);
  });
  test("a reviewer that says valid lets the cancel through, and the journal says so", async () => {
    const c = cancel([entry], { review: reply("valid", "FOMC changed the thesis, shown in the narrative") });
    await c.run({ grounds: { kind: "other", text: "the thesis flipped after FOMC" } });
    expect(sent.map((x) => x.tool)).toEqual(["cancel"]);
    expect(journal.some((l) => l.startsWith("CANCEL GROUNDS reviewed valid: other"))).toBe(true);
  });
  test("a reviewer that throws, answers nonsense, or is missing refuses the cancel", async () => {
    await expect(cancel([entry], { review: async () => { throw new Error("overloaded"); } }).run({ grounds: { kind: "other", text: "x" } })).rejects.toThrow("the reviewer could not be reached (overloaded)");
    await expect(cancel([entry], { review: async () => "I think it is fine" }).run({ grounds: { kind: "other", text: "x" } })).rejects.toThrow("the reviewer's answer was unreadable");
    await expect(cancel([entry]).run({ grounds: { kind: "other", text: "x" } })).rejects.toThrow("no reviewer is available");
    expect(sent).toEqual([]);
    expect(journal.filter((l) => l.startsWith("CANCEL REFUSED"))).toHaveLength(3);
  });
  test("an entry cancelled with no grounds is refused and the reviewer is not asked", async () => {
    const c = cancel([entry], { review: reply("valid") });
    await expect(c.run({})).rejects.toThrow("grounds are required");
    expect(sent).toEqual([]);
    expect(c.asked).toEqual([]);
  });
  test("an orphan stop leg (no position) and an unknown id need no grounds", async () => {
    const c = cancel([stop], { review: reply("invalid") });
    await c.run({ order_id: "s1" });
    await c.run({ order_id: "gone" });
    expect(sent.map((x) => x.args.orderId)).toEqual(["s1", "gone"]);
    expect(c.asked).toEqual([]);
  });
  test("a ladder is checked once: stale_distance uses the rung nearest the mid, higher_rung_setup the highest recorded rung", async () => {
    const rung = (i: number, px: number) => [{ ...entry, orderId: `e${i}`, price: String(px), orderGroupId: `g${i}` }, { ...stop, orderId: `s${i}`, triggerPrice: "6900", orderGroupId: `g${i}` }, { ...stop, orderId: `t${i}`, type: "take_profit_market", triggerPrice: "7200", orderGroupId: `g${i}` }];
    const orders = [...rung(1, 6990), ...rung(2, 6970), ...rung(3, 6950)];
    const r = (max: number) => rules({ maxEntryDistancePct: max, rungOf: (id) => (id === "e3" ? 4 : 2) });
    await expect(cancel(orders, { review: reply("invalid"), rules: r(0.1) }).run({ ladder: true, grounds: { kind: "higher_rung_setup", asset: "xyz:SP500", rung: 4 } })).rejects.toThrow("cancel refused"); // 4 is not above the highest recorded rung 4
    expect(sent).toEqual([]);
    const c = cancel(orders, { review: reply("valid"), rules: r(0.1) }); // a claimed rung is never verified by code: the reviewer decides
    await c.run({ ladder: true, grounds: { kind: "higher_rung_setup", asset: "xyz:SP500", rung: 5 } });
    expect(sent.map((x) => x.args.orderId)).toEqual(["e1", "e2", "e3"]);
    expect(c.asked).toHaveLength(1);
    expect(journal.filter((l) => l.startsWith("CANCEL GROUNDS reviewed valid"))).toHaveLength(1);
    sent.length = 0;
    await cancel(orders, { review: reply("invalid"), rules: r(0.1) }).run({ ladder: true, grounds: { kind: "stale_distance" } }); // the nearest rung 6990 is 0.143% away
    expect(sent).toHaveLength(3);
    await expect(cancel(orders, { review: reply("invalid"), rules: r(0.2) }).run({ ladder: true, grounds: { kind: "stale_distance" } })).rejects.toThrow("cancel refused"); // 0.143% is within 0.2%, though the far rungs are not
    expect(sent).toHaveLength(3);
  });
  test("paused: the reviewer is not called and the call reports PAUSED as before; dry run still sends nothing", async () => {
    const c = cancel([entry], { paused: true, review: reply("invalid") });
    expect(await c.run({ grounds: { kind: "other", text: "x" } })).toStartWith("PAUSED");
    expect(await cancel([entry], { paused: true }).run({})).toStartWith("PAUSED");
    expect(c.asked).toEqual([]);
    expect(sent).toEqual([]);
    expect(await cancel([entry], { dry: true, review: reply("valid") }).run({ grounds: { kind: "other", text: "x" } })).toStartWith("DRY_RUN");
    expect(sent).toEqual([]);
    await expect(cancel([entry], { dry: true, review: reply("invalid", "no") }).run({ grounds: { kind: "other", text: "x" } })).rejects.toThrow("cancel refused");
  });
  test("both tools declare the grounds field", () => {
    const tools = makeTools({ client: fakeClient(), dry: () => false, paused: () => false, journal: () => {}, thesisFile });
    expect(tools.find((x) => x.name === "cancel_order")!.inputSchema.shape.grounds.isOptional()).toBe(false);
    expect(tools.find((x) => x.name === "open_bracket")!.inputSchema.shape.grounds.isOptional()).toBe(true);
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
    await expect(t({ ...gold, leverage: 20, stop: 3910 })).rejects.toThrow("too close to the estimated liquidation price 3900.00"); // 2.25% away; 20x liquidates at 2.5% (limit 2%)
    await t({ ...gold, leverage: 20, stop: 3925 });
    await expect(t({ asset: "xyz:CL", side: "long", quantity: 1, stop: 57, take_profit: 65, leverage: 10, reason: "t" })).rejects.toThrow("at 10x"); // 5% away
    await t({ asset: "xyz:CL", side: "long", quantity: 1, stop: 58, take_profit: 65, leverage: 10, reason: "t" }); // 3.3%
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
    await run({ asset: "xyz:GOLD", leverage: 15, reason: "t" });
    await run({ asset: "xyz:SP500", leverage: 30, reason: "t" });
    expect(sent.map((s) => [s.args.asset, s.args.leverage])).toEqual([["xyz:GOLD", 15], ["xyz:SP500", 30]]);
  });
});

describe("per-market leverage and position caps", () => {
  const gold = { asset: "xyz:GOLD", side: "long", quantity: 1, stop: 3950, take_profit: 4200, reason: "t" }; // mid 4000
  const withLev = (g: number) => levs().map((l) => (l.asset === "xyz:GOLD" ? { ...l, leverage: g } : l));
  const run = (client: DeskClient) => {
    const t = makeTools({ client, dry: () => false, paused: () => false, journal: () => {}, thesisFile }).find((x) => x.name === "open_bracket")!;
    return (i: object) => t.run(i);
  };
  test("leverage above the market's maximum is refused", async () => {
    await expect(run(fakeClient(state(), withLev(25)))({ ...gold, leverage: 25 })).rejects.toThrow("1 to 20 for GOLD"); // asked for 25x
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
  test("open_bracket binds the plan to the entry ORDER (not to asset and side), once the order is really sent", async () => {
    const t = withStore(fakeClient(), "open_bracket");
    await t.run(long);
    const plans = Object.values(t.store.all());
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ id: "order:o1", orderId: "o1", asset: "xyz:SP500", side: "long", at: 7050, before: [] });
    expect(plans[0]!.positionId).toBeUndefined();
    const s = withStore(fakeClient(), "open_bracket");
    await s.run({ ...long, side: "short", stop: 7050, take_profit: 6800, breakeven_at: 6950 });
    expect(Object.values(s.store.all())[0]).toMatchObject({ side: "short", at: 6950 });
  });
  test("positions that already exist on that asset and side are remembered, so the plan never adopts one of them", async () => {
    const pos = { positionId: "old", asset: "xyz:SP500", positionSide: "long" as const, quantity: "1", entryPrice: "6800", unrealizedPnl: "0" };
    const t = withStore(fakeClient({ ...state(), positions: [pos] }), "open_bracket");
    await t.run(long);
    expect(Object.values(t.store.all())[0]!.before).toEqual(["old"]);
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
  test("cancel_order on the entry order drops its plan", async () => {
    const t = withStore(fakeClient({ ...state(), orders: [{ orderId: "o1", asset: "xyz:SP500", type: "limit", side: "buy", positionSide: "long", status: "open", quantity: "1", price: "6990", reduceOnly: false }] }), "open_bracket");
    await t.run(long);
    expect(Object.keys(t.store.all())).toEqual(["order:o1"]);
    const cancel = makeTools({ client: fakeClient({ ...state(), orders: [{ orderId: "o1", asset: "xyz:SP500", type: "limit", side: "buy", positionSide: "long", status: "open", quantity: "1", price: "6990", reduceOnly: false }] }), dry: () => false, paused: () => false, journal: () => {}, thesisFile, breakeven: t.store }).find((x) => x.name === "cancel_order")!;
    thesisLevels();
    await cancel.run({ order_id: "o1", grounds: longHit, reason: "t" });
    expect(t.store.all()).toEqual({});
  });
  test("a cancel that was only a dry run keeps the plan", async () => {
    const store = createBreakevenStore(null);
    store.add({ id: "order:o1", orderId: "o1", asset: "xyz:SP500", side: "long", at: 7050, before: [], failures: 0, nextTryAt: 0 });
    const cancel = makeTools({ client: fakeClient(), dry: () => true, paused: () => false, journal: () => {}, thesisFile, breakeven: store }).find((x) => x.name === "cancel_order")!;
    await cancel.run({ order_id: "o1", reason: "t" });
    expect(Object.keys(store.all())).toEqual(["order:o1"]);
  });
  test("set_breakeven arms an existing position (bound to its id), replaces an earlier plan for it, and works without sending orders", async () => {
    const pos = { positionId: "p", asset: "xyz:SP500", positionSide: "short" as const, quantity: "1", entryPrice: "7100", unrealizedPnl: "0" };
    const t = withStore(fakeClient({ ...state(), positions: [pos] }), "set_breakeven", true);
    await t.run({ asset: "xyz:SP500", price: 6950, reason: "t" });
    expect(Object.values(t.store.all())[0]).toMatchObject({ id: "position:p", positionId: "p", side: "short", at: 6950 });
    expect(sent).toEqual([]);
    await t.run({ asset: "xyz:SP500", price: 6900, reason: "t" });
    expect(Object.values(t.store.all())).toHaveLength(1);
    expect(Object.values(t.store.all())[0]!.at).toBe(6900);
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

describe("move_stop only tightens", () => {
  const stopLeg = (side: "sell" | "buy", trigger: string, id = "s1") => ({ orderId: id, asset: "xyz:SP500", type: "stop_market", side, positionSide: side === "sell" ? "long" : "short", status: "open", quantity: "1", triggerPrice: trigger, reduceOnly: true });
  const move = (orders: any[], side: "long" | "short", trigger: number) =>
    tool(fakeClient({ ...state(), orders }), false, "move_stop")({ position_id: "p", asset: "xyz:SP500", position_side: side, quantity: 1, trigger_price: trigger, reason: "t" });
  test("a long's stop never moves down, a short's never up", async () => {
    await expect(move([stopLeg("sell", "6950")], "long", 6940)).rejects.toThrow("a long stop only moves toward the price: 6940 is looser than the current stop 6950");
    await expect(move([stopLeg("buy", "7050")], "short", 7060)).rejects.toThrow("a short stop only moves toward the price: 7060 is looser than the current stop 7050");
    expect(sent).toEqual([]);
    await move([stopLeg("sell", "6950")], "long", 6960);
    await move([stopLeg("buy", "7050")], "short", 7040);
    await move([stopLeg("sell", "6950")], "long", 6950);
    expect(sent).toHaveLength(3);
  });
  test("the tightest of several stops is the bar; no stop at all means nothing to loosen", async () => {
    await expect(move([stopLeg("sell", "6900"), stopLeg("sell", "6960", "s2")], "long", 6950)).rejects.toThrow("current stop 6960");
    await move([], "long", 6500);
    expect(sent).toHaveLength(1);
  });
});

describe("entry rules: limits at levels, with a real stop and a reason", () => {
  const NOW = Date.UTC(2026, 11, 3, 12, 0);
  const cfg = { minEntryOffsetPct: 0.1, levelTolerancePct: 0.15, minStopAtr: 0.5, minRR: 2, maxNewEntriesPerDay: 3, reentryCooldownMin: 120, minConfidence: 0, catalystHorizonH: 24, confidenceSize: { 3: 60, 4: 80, 5: 100 } }; // minConfidence 0: the score gate is tested in its own block
  const MS: Record<string, number> = { "5m": 300_000, "4h": 14_400_000, "1d": 86_400_000 };
  /** Calm candles around `mid`: 5m bars 0.1% tall, 4h 1%, 1d 2%; `swing(i)` may reshape bar i. */
  const bars = (interval: string, mid: number, tall: number, swing: (i: number) => Partial<Candle> = () => ({})): Candle[] =>
    Array.from({ length: 40 }, (_, i) => ({ t: Math.floor(NOW / MS[interval]!) * MS[interval]! - (40 - i) * MS[interval]!, o: mid, h: mid * (1 + tall / 2), l: mid * (1 - tall / 2), c: mid, ...swing(i) }));
  const series = (mid = 7000, o: { h4?: (i: number) => Partial<Candle>; d1?: (i: number) => Partial<Candle>; m5?: (i: number) => Partial<Candle> } = {}) =>
    async (_a: string, iv: string) => (iv === "5m" ? bars("5m", mid, 0.001, o.m5) : iv === "4h" ? bars("4h", mid, 0.01, o.h4) : bars("1d", mid, 0.02, o.d1));
  const thesisPath = join(mkdtempSync(join(tmpdir(), "thesis-rules-")), "THESIS.md");
  writeFileSync(thesisPath, "## Thesis\nbearish\n\n## Levels\n| | SP500 |\n|-|-|\n| 61.8% | 6992 |\n| 38.2% | 7250 |\n| Shelf | 7398-7437 |\n");
  let entries: number, stopout: number | null, blackout: { name: string } | null, events: EventRec[], released: number, digest: string | null, logged: EntryRecord[];
  const open = (candles = series(), client: DeskClient = fakeClient(), over: { dry?: boolean; cfg?: Partial<typeof cfg & { maxEntryDistancePct: number }>; bias?: "long" | "short" | "flat" | null; chase?: ChaseStore } = {}) => {
    const t = makeTools({
      client, dry: () => over.dry ?? false, paused: () => false, journal: () => {}, thesisFile: thesisPath, chase: over.chase,
      rules: { bias: () => over.bias ?? null, cfg: () => ({ ...cfg, ...over.cfg }), candles, now: () => NOW, blackout: () => blackout, events: () => events, entriesToday: () => entries, reserveEntry: () => (entries < cfg.maxNewEntriesPerDay ? (entries++, true) : false), releaseEntry: () => { entries--; released++; }, lastStopoutAt: () => stopout, digest: () => digest, logEntry: (e) => void logged.push(e) },
    }).find((x) => x.name === "open_bracket")!;
    return (i: object) => t.run(i);
  };
  // a long limit 0.14% under the 7000 mid, anchored on the thesis' 6992, 60 stop, 2.3R
  const long = { asset: "xyz:SP500", side: "long", quantity: 1, entry_price: 6990, stop: 6930, take_profit: 7130, level: 6992, level_source: "thesis", confidence: { level: "", catalyst: "", htf: "", narrative: "", rr: "" }, reason: "t" };
  const short = { ...long, side: "short", entry_price: 7010, stop: 7070, take_profit: 6870, level: 7437, level_source: "thesis" };
  beforeEach(() => { entries = 0; stopout = null; blackout = null; events = []; released = 0; digest = null; logged = []; });

  test("a quiet market blocks new entries unless quietEntries is on; an active one does not", async () => {
    const quiet = (over: { quietEntries?: boolean }, regime: "quiet" | "active") => {
      const t = makeTools({ client: fakeClient(), dry: () => false, paused: () => false, journal: () => {}, thesisFile: thesisPath,
        rules: { cfg: () => ({ ...cfg, ...over }), regime: () => regime, candles: series(), now: () => NOW, blackout: () => null, events: () => [], entriesToday: () => 0, reserveEntry: () => true, releaseEntry: () => {}, lastStopoutAt: () => null, digest: () => null, logEntry: () => {} } }).find((x) => x.name === "open_bracket")!;
      return t.run(long);
    };
    await expect(quiet({}, "quiet")).rejects.toThrow("SP500 is in a quiet regime");
    expect(sent).toEqual([]);
    await quiet({ quietEntries: true }, "quiet");
    await quiet({}, "active");
    expect(sent).toHaveLength(2);
  });

  describe("mode chase: go with the thesis, now", () => {
    // a short chase at 6996.5 (the mid 7000 less 0.05%), its STOP anchored on the thesis' 7437, 5x so the 6% stop fits the liquidation buffer
    const chaseShort = { asset: "xyz:SP500", side: "short", quantity: 1, stop: 7437, take_profit: 6000, level: 7437, level_source: "thesis", leverage: 5, mode: "chase", confidence: { level: "", catalyst: "", htf: "", narrative: "", rr: "" }, reason: "t" };
    test("allowed with the journaled bias on its side: a marketable limit at the touch, structural guards only, one chase registered, one slot", async () => {
      const store = createChaseStore(null);
      await open(series(), fakeClient(), { bias: "short", chase: store })(chaseShort);
      expect(chasePrice("short", 7000, 0.05, "xyz:SP500")).toBe(6996.5);
      const placed = sent.find((x) => x.tool === "bracket")!;
      expect(placed.args).toMatchObject({ side: "short", entryPrice: 6996.5, stop: 7437, takeProfit: 6000, upkeep: true });
      expect(store.all()).toMatchObject([{ asset: "xyz:SP500", side: "short", firstPx: 6996.5, px: 6996.5, stop: 7437, leverage: 5, entryId: "o1" }]);
      expect(entries).toBe(1);
    });
    test("refused against the bias, with no bias journaled, or on flat; the level-mode rules still apply to mode level", async () => {
      const run = (bias: "long" | "short" | "flat" | null) => open(series(), fakeClient(), { bias, chase: createChaseStore(null) })(chaseShort);
      await expect(run("long")).rejects.toThrow("a chase must go with the current thesis bias: the journaled BIAS is long");
      await expect(run(null)).rejects.toThrow("BIAS is missing");
      await expect(run("flat")).rejects.toThrow("BIAS is flat");
      await expect(open(series(), fakeClient(), { bias: "short" })({ ...chaseShort, mode: "level" })).rejects.toThrow("must be limit orders"); // level mode keeps its rules
      expect(sent).toEqual([]);
    });
    test("needs a catalyst and the minimum confidence; the stop must sit on a real level", async () => {
      await expect(open(series(), fakeClient(), { bias: "short", chase: createChaseStore(null), cfg: { catalystHorizonH: 0.01 } })(chaseShort)).rejects.toThrow("a chase needs a catalyst");
      await expect(open(series(), fakeClient(), { bias: "short", chase: createChaseStore(null), cfg: { minConfidence: 5 } })(chaseShort)).rejects.toThrow("below the minimum 5");
      await expect(open(series(), fakeClient(), { bias: "short", chase: createChaseStore(null) })({ ...chaseShort, stop: 7440, level: 7500 })).rejects.toThrow("not within");
      await expect(open(series(), fakeClient(), { bias: "short", chase: createChaseStore(null) })({ ...chaseShort, level_source: "event" })).rejects.toThrow("must be thesis, 4h or 1d");
      await expect(open(series(), fakeClient(), { bias: "short", chase: createChaseStore(null) })({ ...chaseShort, take_profit: 6900 })).rejects.toThrow("reward:risk");
      expect(sent).toEqual([]);
    });
    test("replaces cancels the stale resting entry in the same step, then places the chase; one slot", async () => {
      const w = world({ orders: shortBracket() });
      const store = createChaseStore(null);
      await open(series(), w.client, { bias: "short", chase: store, cfg: { maxEntryDistancePct: 1 } })({ ...chaseShort, replaces: "7424.9", grounds: { kind: "stale_distance" } });
      expect(sent.map((x) => x.tool === "setLeverage" ? `lev ${x.args.leverage}` : x.tool)).toEqual(["cancel", "lev 5", "bracket"]); // the old entry (its legs went with it), the leverage on the now clear asset, the chase
      expect(sent[0]!.args.orderId).toBe("e1");
      expect(entries).toBe(1);
      await expect(open(series(), world({ orders: shortBracket() }).client, { bias: "short", chase: store })({ ...chaseShort, replaces: "7000" })).rejects.toThrow('no resting short entry on xyz:SP500 matches "7000"');
    });
    test("replaces without grounds, or with grounds the code cannot verify and no reviewer, is refused: nothing is cancelled, the slot goes back", async () => {
      const store = createChaseStore(null), w = world({ orders: shortBracket() });
      await expect(open(series(), w.client, { bias: "short", chase: store })({ ...chaseShort, replaces: "7424.9" })).rejects.toThrow("grounds are required");
      expect(sent).toEqual([]);
      await expect(open(series(), w.client, { bias: "short", chase: store })({ ...chaseShort, replaces: "7424.9", grounds: { kind: "stale_distance" } })).rejects.toThrow("cancel refused, the order stays");
      expect(sent).toEqual([]);
      expect(entries).toBe(0);
      expect(released).toBe(1);
      expect(w.st.orders).toHaveLength(3);
    });
  });

  describe("a thesis ZONE needs a ladder; a precise level stays a single limit", () => {
    // the fixture thesis has the shelf 7398-7437 (a zone), and the single prices 6992 and 7250
    const shelf = { ...short, entry_price: 7437, level: 7437, stop: 7497, take_profit: 7317 };
    test("a level-mode entry inside the zone, at its edge, or within the level tolerance (0.15% of price) of an edge is refused with the ladder to resend", async () => {
      const msg = 'SP500 entry 7437 sits in the thesis zone 7398-7437 ("Shelf"): a zone is a range, not a price, and one limit commits the whole size to a single price in it. Resend as mode "ladder" with zone_from 7398, zone_to 7437, rungs 3 and the same stop, take_profit and level (single-price levels stay single limits)';
      await expect(open()(shelf)).rejects.toThrow(msg);
      await expect(open()({ ...shelf, entry_price: 7420 })).rejects.toThrow("sits in the thesis zone 7398-7437");
      await expect(open()({ ...shelf, entry_price: 7447 })).rejects.toThrow("sits in the thesis zone 7398-7437"); // 10 over the edge: within 0.15% (11.2)
      await expect(open()({ ...shelf, entry_price: 7455 })).rejects.not.toThrow("thesis zone"); // beyond the tolerance it is not "in" the zone (the level check speaks instead)
      expect(sent).toEqual([]);
    });
    test("single prices (a fib row, a swing, a day high) are allowed; the suggested ladder itself goes through", async () => {
      await open()({ ...short, entry_price: 7250, level: 7250, stop: 7310, take_profit: 7130 });
      await open()({ ...long }); // 6990 anchored on the thesis' 6992
      expect(sent).toHaveLength(2);
      sent.length = 0;
      await open()({ ...short, mode: "ladder", entry_price: undefined, zone_from: 7398, zone_to: 7437, rungs: 3, stop: 7497, take_profit: 7200, level: 7437, leverage: 25 });
      expect(sent.filter((x) => x.tool === "bracket")).toHaveLength(3);
    });
    test("a zone wider than 1.5 x the 4h ATR is offered clipped to its near end, so the suggestion is itself a valid ladder", async () => {
      const wide = join(mkdtempSync(join(tmpdir(), "thesis-wide-")), "THESIS.md");
      writeFileSync(wide, "## Levels\n| | SP500 |\n|-|-|\n| Range | 7400-7600 |\n");
      const t = (name = "open_bracket") => makeTools({ client: fakeClient(), dry: () => false, paused: () => false, journal: () => {}, thesisFile: wide,
        rules: { cfg: () => cfg, candles: series(), now: () => NOW, blackout: () => null, events: () => [], entriesToday: () => 0, reserveEntry: () => true, releaseEntry: () => {}, lastStopoutAt: () => null, digest: () => null, logEntry: () => {} } }).find((x) => x.name === name)!;
      const level = { ...short, entry_price: 7500, level: 7400, stop: 7560, take_profit: 7000, leverage: 15 };
      await expect(t().run(level)).rejects.toThrow('sits in the thesis zone 7400-7600 ("Range")');
      await expect(t().run(level)).rejects.toThrow('zone_from 7400, zone_to 7504.9 (the zone is 200 wide, over 1.5 x the 4h ATR14 70.00, so this is its lower 104.89 only)');
      await t().run({ ...level, entry_price: undefined, mode: "ladder", zone_from: 7400, zone_to: 7504.9, rungs: 3 }); // exactly what it said
      expect(sent.filter((x) => x.tool === "bracket")).toHaveLength(3);
    });
    test("a long's zone is offered from its top (the end nearest the mid)", async () => {
      const demand = join(mkdtempSync(join(tmpdir(), "thesis-demand-")), "THESIS.md");
      writeFileSync(demand, "## Levels\n| | SP500 |\n|-|-|\n| Demand | 6880 - 6930 |\n");
      const t = makeTools({ client: fakeClient(), dry: () => false, paused: () => false, journal: () => {}, thesisFile: demand,
        rules: { cfg: () => cfg, candles: series(), now: () => NOW, blackout: () => null, events: () => [], entriesToday: () => 0, reserveEntry: () => true, releaseEntry: () => {}, lastStopoutAt: () => null, digest: () => null, logEntry: () => {} } }).find((x) => x.name === "open_bracket")!;
      await expect(t.run({ ...long, entry_price: 6925, level: 6930, stop: 6850, take_profit: 7200 })).rejects.toThrow('thesis zone 6880-6930 ("Demand")');
      await expect(t.run({ ...long, entry_price: 6925, level: 6930, stop: 6850, take_profit: 7200 })).rejects.toThrow("zone_from 6930, zone_to 6880");
    });
    test("no zone to find (no thesis, unparseable table, no column for the market): nothing is blocked", async () => {
      const bare = join(mkdtempSync(join(tmpdir(), "thesis-bare-")), "THESIS.md");
      writeFileSync(bare, "## Levels\n| | Shelf |\n|-|-|\n| SP500 | 7398-7437 |\n"); // the market is in the row, not the header: not read as a zone
      const t = makeTools({ client: fakeClient(), dry: () => false, paused: () => false, journal: () => {}, thesisFile: bare,
        rules: { cfg: () => cfg, candles: series(), now: () => NOW, blackout: () => null, events: () => [], entriesToday: () => 0, reserveEntry: () => true, releaseEntry: () => {}, lastStopoutAt: () => null, digest: () => null, logEntry: () => {} } }).find((x) => x.name === "open_bracket")!;
      await t.run(shelf); // the entry is judged by the other rules only
      expect(sent.filter((x) => x.tool === "bracket")).toHaveLength(1);
    });
  });

  describe("no entry beyond the stop of the position it adds to", () => {
    const own = { positionId: "p", asset: "xyz:SP500", positionSide: "short" as const, quantity: "1", entryPrice: "7400", unrealizedPnl: "0" };
    const stopLeg = (trig: string, o: object = {}) => ({ orderId: "own", asset: "xyz:SP500", type: "stop_market", side: "buy", positionSide: "long", status: "open", quantity: "1", triggerPrice: trig, reduceOnly: true, ...o });
    const add = { asset: "xyz:SP500", side: "short", quantity: 1, stop: 7720, take_profit: 7300, entry_price: 7685, level: 7685, level_source: "thesis", reason: "t" };
    const run = (positions: any[], orders: any[], over: object = {}) => tool(fakeClient({ ...state(), positions, orders }), false, "open_bracket")({ ...add, ...over });
    test("a short add-on at or above the position's stop is refused, naming both; below it is fine", async () => {
      await expect(run([own], [stopLeg("7520")])).rejects.toThrow("SP500 already has a short position (entry 7400) with its stop at 7520: a short entry at 7685 is above that stop and could only fill after the position is stopped out. Place it before the stop (or move the stop first), or skip it");
      await expect(run([own], [stopLeg("7520")], { entry_price: 7520 })).rejects.toThrow("entry at 7520");
      await run([own], [stopLeg("7520")], { entry_price: 7500, stop: 7560 });
      expect(sent).toHaveLength(1);
    });
    test("a long add-on at or below the stop is refused", async () => {
      const long = { ...own, positionSide: "long" as const, entryPrice: "6900" };
      await expect(run([long], [stopLeg("6800", { side: "sell" })], { side: "long", entry_price: 6790, stop: 6700, take_profit: 7200 })).rejects.toThrow("a long entry at 6790 is below that stop");
      await run([long], [stopLeg("6800", { side: "sell" })], { side: "long", entry_price: 6850, stop: 6800, take_profit: 7200 });
    });
    test("every rung of a ladder counts, a chase too; the other side and the other market are not affected", async () => {
      const lad = { ...add, mode: "ladder", entry_price: undefined, zone_from: 7500, zone_to: 7560, rungs: 3, stop: 7620 };
      await expect(run([own], [stopLeg("7520")], lad)).rejects.toThrow("a short entry at 7530 is above that stop"); // 7500 fits, 7530 does not
      expect(sent).toEqual([]);
      await run([{ ...own, positionSide: "long" as const }], [stopLeg("7520", { side: "sell" })], { entry_price: 7500, stop: 7560 }); // a long position: a short entry is no add-on
      await run([{ ...own, asset: "xyz:XYZ100" }], [stopLeg("7520", { asset: "xyz:XYZ100" })], { entry_price: 7500, stop: 7560 });
      expect(sent).toHaveLength(2);
    });
    test("the position's OWN stop counts, not a waiting entry's leg; no stop at all blocks nothing here", async () => {
      const rung = [{ orderId: "re", asset: "xyz:SP500", type: "limit", side: "sell", positionSide: "short", status: "open", quantity: "1", price: "7600", reduceOnly: false, orderGroupId: "gr" }, stopLeg("7520", { orderId: "rs", orderGroupId: "gr" })];
      await run([own], [...rung], { entry_price: 7650, stop: 7720 }); // only a resting rung's leg at 7520: the position has no stop of its own
      await expect(run([own], [...rung, stopLeg("7640")], { entry_price: 7650 })).rejects.toThrow("with its stop at 7640"); // its own stop is 7640, not the rung's 7520
      await run([own], [...rung, stopLeg("7700")], { entry_price: 7650, stop: 7720 }); // 7650 is below its own stop 7700
      expect(sent).toHaveLength(2);
    });
    test("a chase beyond the stop is refused (with its store and rules)", async () => {
      const client = fakeClient({ ...state(), positions: [own], orders: [stopLeg("6990")] });
      const t = makeTools({ client, dry: () => false, paused: () => false, journal: () => {}, thesisFile: thesisPath, chase: createChaseStore(null),
        rules: { bias: () => "short", cfg: () => cfg, candles: series(), now: () => NOW, blackout: () => null, events: () => [], entriesToday: () => 0, reserveEntry: () => true, releaseEntry: () => {}, lastStopoutAt: () => null, digest: () => null, logEntry: () => {} } }).find((x) => x.name === "open_bracket")!;
      await expect(t.run({ asset: "xyz:SP500", side: "short", quantity: 1, stop: 7437, take_profit: 6000, level: 7437, level_source: "thesis", leverage: 5, mode: "chase", reason: "t" })).rejects.toThrow("a short entry at 6996.5 is above that stop");
    });
  });

  describe("mode ladder: spread the entry over a zone", () => {
    // a short shelf 7400-7440 on SP500 (mid 7000, 30x): rungs 7400 / 7420 / 7440, one stop 7490 and take profit 7200 beyond it; the thesis' 7437 is inside the zone
    const ladder = { asset: "xyz:SP500", side: "short", quantity: 6, stop: 7490, take_profit: 7200, level: 7437, level_source: "thesis", mode: "ladder", zone_from: 7400, zone_to: 7440, rungs: 3, leverage: 30, confidence: { level: "", catalyst: "", htf: "", narrative: "", rr: "" }, reason: "t" };
    const rungs = () => sent.filter((x) => x.tool === "bracket").map((x) => [x.args.entryPrice, x.args.quantity]);
    const xs = (orders: any[]) => orders.map((o) => ({ ...o, orderId: `x${o.orderId}`, orderGroupId: "gx" })); // a lone bracket beside the ladder
    /** A desk (SP500 at 30x) whose brackets get their own ids, failing on call number `failAt` (0-based) when given. */
    const desk = (failAt?: number, orders: any[] = []) => {
      const w = world({ orders });
      w.lv.find((l) => l.asset === "xyz:SP500")!.leverage = 30;
      let n = 0;
      return { ...w, client: { ...w.client, bracket: async (a: any) => { if (n === failAt) throw new Error("rejected: price tick"); n++; sent.push({ tool: "bracket", args: a }); return { ok: true as const, orderIds: [`r${n}`, `rs${n}`, `rt${n}`], notify: "queued" as const }; } } as unknown as DeskClient };
    };

    test("places one limit bracket per rung, nearest first, deeper rungs bigger, each with the shared stop and take profit; one slot, one record", async () => {
      const out = await open(series(), desk().client)(ladder);
      expect(rungs()).toEqual([[7400, 1], [7420, 2], [7440, 3]]);
      expect(sent.every((x) => x.args.stop === 7490 && x.args.takeProfit === 7200 && x.args.side === "short")).toBe(true);
      expect(sent.some((x) => x.args.upkeep)).toBe(false); // a fresh entry, not an upkeep re-place
      expect(entries).toBe(1);
      expect(logged).toMatchObject([{ orderId: "r1", qty: 6 }]);
      expect(out).toContain("ladder: 3 rungs [7400 x1, 7420 x2, 7440 x3] avg 7426.6667");
    });
    test("equal splits evenly; the total is the quantity, cut like a single entry", async () => {
      await open(series(), desk().client)({ ...ladder, distribution: "equal" });
      expect(rungs()).toEqual([[7400, 2], [7420, 2], [7440, 2]]);
      sent.length = 0;
      const out = await open(series(), desk().client)({ ...ladder, quantity: 100000 }); // far over the margin room: cut to the confidence share of the margin-allowed size, then split
      expect(out).toContain("size cut from 100000 to");
      const total = sent.reduce((a, x) => a + x.args.quantity, 0);
      expect(total).toBeGreaterThan(6);
      expect(total * 7426.67 / 30).toBeLessThanOrEqual(0.8 * 50000 - 10000); // the margin the ladder needs fits the room
    });
    test("aggregate guards: the margin cap judges the whole ladder (each rung alone fits, the three together do not)", async () => {
      const noRules = tool(fakeClient(state({ totalInitialMargin: "36000" }), levs(30)), false, "open_bracket"); // room 4000 of the 80% cap; rungs of 5 / 10 / 15 need about 1.2k / 2.5k / 3.7k
      await expect(noRules({ ...ladder, quantity: 30 })).rejects.toThrow("over 80% of equity");
      expect(sent).toEqual([]);
      await noRules({ ...ladder, quantity: 15 }); // 3.7k together
      expect(sent).toHaveLength(3);
    });
    test("aggregate guards: the liquidation buffer binds the worst rung (the one farthest from the stop)", async () => {
      // stop 7535 at 30x: fine for the far rung 7440 (95 of 99 allowed) but not for the near rung 7400 (135 of 99)
      await expect(open(series(), desk().client)({ ...ladder, stop: 7535, take_profit: 7000 })).rejects.toThrow("too close to the estimated liquidation price 7523.33"); // (a take profit far enough that the near rung's reward:risk is not what refuses it first)
      expect(sent).toEqual([]);
    });
    test("entry rules: the near rung keeps the minimum offset, the far rung the stop floor, every rung sits below the stop, the level lies in the zone", async () => {
      const run = (o: object) => open(series(), desk().client)({ ...ladder, ...o });
      await expect(run({ zone_from: 7003, zone_to: 7440, take_profit: 6900 })).rejects.toThrow("only 0.043% from the mid"); // the nearest rung
      await expect(run({ stop: 7445 })).rejects.toThrow("below 0.5 x the 4h ATR14"); // the far rung is 5 from the stop
      await expect(run({ stop: 7430 })).rejects.toThrow("Short needs"); // a rung above the stop
      await expect(run({ level: 7600 })).rejects.toThrow("not within");
      await expect(run({ take_profit: 7350 })).rejects.toThrow("reward:risk is 0.56"); // judged at the near rung
      expect(sent).toEqual([]);
    });
    test("every rung must work on its own: reward:risk binds the NEAR rung even when the average passes, and the zone may not be wider than 1.5 x the 4h ATR", async () => {
      // near rung 7400: 90 risk, 110 reward = 1.2R; the average 7426.7 would be 2.2R
      await expect(open(series(), desk().client)({ ...ladder, take_profit: 7290 })).rejects.toThrow("reward:risk is 1.22");
      await open(series(), desk().client)({ ...ladder, take_profit: 7200 }); // 2.2R at the near rung
      expect(rungs()).toHaveLength(3);
      sent.length = 0;
      // the 4h bars are 1% tall, ATR 70: 1.5 x = 105 wide at most; 7400-7510 is 110 (stop above it)
      await expect(open(series(), desk().client)({ ...ladder, zone_to: 7510, stop: 7580, take_profit: 7000 })).rejects.toThrow("is 110.00 wide, over 1.5 x the 4h ATR14");
      expect(sent).toEqual([]);
    });
    test("fewer than two rungs left after rounding is refused; field misuse is refused", async () => {
      const run = tool(fakeClient(state(), levs(30)), false, "open_bracket");
      await expect(run({ ...ladder, quantity: 0.001, rungs: 5 })).rejects.toThrow("leaves 1 rung");
      await expect(run({ ...ladder, entry_price: 7400 })).rejects.toThrow("not entry_price");
      await expect(run({ ...ladder, zone_to: undefined })).rejects.toThrow("needs zone_from, zone_to and rungs");
      await expect(run({ ...ladder, mode: "level", entry_price: 7400 })).rejects.toThrow("belong to mode ladder only");
      await expect(run({ ...ladder, zone_from: 7400, zone_to: 7400.1 })).rejects.toThrow("too narrow");
      expect(sent).toEqual([]);
    });
    test("all or nothing: a rung that fails cancels the rungs already placed (they take their legs along), frees the slot, and says so", async () => {
      await expect(open(series(), desk(2).client)(ladder)).rejects.toThrow("ladder rung 3 of 3 at 7440 failed: rejected: price tick. Rolled back 2 of 2 order(s) this call placed (2 rung(s)). Nothing of this ladder is left resting."); // the third is rejected
      expect(sent.filter((x) => x.tool === "cancel").map((x) => x.args.orderId)).toEqual(["r1", "r2"]);
      expect(rungs()).toHaveLength(2);
      expect(entries).toBe(0);
      expect(released).toBe(1);
      expect(logged).toEqual([]);
    });
    describe("the failed rung's own orders are rolled back too", () => {
      /** A desk where the third rung's /bracket fails the way Propr's can: `fail(w)` runs at that call (it may leave orders on the book) and throws. */
      const failing = (fail: (w: ReturnType<typeof desk>) => Promise<unknown> | void) => {
        const w = desk();
        const ok = w.client.bracket;
        let n = 0;
        w.client.bracket = (async (a: any) => { if (n++ === 2) { sent.push({ tool: "bracket", args: a }); return fail(w); } return ok(a); }) as any;
        return w;
      };
      const restOrder = (id: string, group: string) => [
        { orderId: id, asset: "xyz:SP500", type: "limit", side: "sell", positionSide: "short", status: "open", quantity: "3", price: "7440", reduceOnly: false, orderGroupId: group },
        { ...leg(`${id}t`, "take_profit_market", "7200"), quantity: "3", orderGroupId: group },
      ];
      test("a rejected leg: the 502 body lists the orders that WERE accepted (entry, take profit); they are cancelled with rungs 1 and 2, and the message says what was rolled back", async () => {
        const w = failing(async (d) => { d.st.orders.push(...restOrder("f1", "gf")); throw new ApiError("Rejected by Propr: stop_market", 502, { ok: false, orderIds: ["f1", "f1t"] }); });
        await expect(open(series(), w.client)(ladder)).rejects.toThrow("ladder rung 3 of 3 at 7440 failed: Rejected by Propr: stop_market. Rolled back 4 of 4 order(s) this call placed (2 rung(s) and 2 order(s) of the failed rung). Nothing of this ladder is left resting.");
        expect(sent.filter((x) => x.tool === "cancel").map((x) => x.args.orderId)).toEqual(["r1", "r2", "f1", "f1t"]);
        expect(w.st.orders).toEqual([]); // nothing rests
        expect(entries).toBe(0);
      });
      test("a timeout after the desk accepted the rung: no ids come back, so the book is read and the new matching entry (and its legs) is cancelled", async () => {
        const w = failing(async (d) => { d.st.orders.push(...restOrder("f2", "gf2")); throw new Error("timed out: state unknown"); });
        await expect(open(series(), w.client)(ladder)).rejects.toThrow("Rolled back 4 of 4 order(s) this call placed (2 rung(s) and 2 order(s) of the failed rung). Nothing of this ladder is left resting.");
        expect(sent.filter((x) => x.tool === "cancel").map((x) => x.args.orderId)).toEqual(["r1", "r2", "f2", "f2t"]);
        expect(w.st.orders).toEqual([]);
      });
      test("a reply without an order id is the same case; an order that was there before the call is never touched", async () => {
        const w = failing(async (d) => { d.st.orders.push(...restOrder("f3", "gf3")); return { ok: true as const, orderIds: [], notify: "queued" as const }; });
        w.st.orders.push(...restOrder("old", "gold")); // an earlier entry at the same price and size, not from this call
        await expect(open(series(), w.client)(ladder)).rejects.toThrow("the desk returned no order id. Rolled back 4 of 4");
        expect(sent.filter((x) => x.tool === "cancel").map((x) => x.args.orderId)).toEqual(["r1", "r2", "f3", "f3t"]);
        expect(w.st.orders.map((o) => o.orderId)).toEqual(["old", "oldt"]);
      });
      test("when the book cannot be read the message says so instead of claiming nothing is left", async () => {
        const w = failing(async () => { throw new Error("timed out"); });
        const state = w.client.state;
        w.client.state = (async () => { if (sent.filter((x) => x.tool === "bracket").length >= 3) throw new Error("desk down"); return state(); }) as any;
        const e = await open(series(), w.client)(ladder).catch((x: Error) => x);
        expect((e as Error).message).toContain("Could not read the book to look for the failed rung's orders (desk down): check get_state for any order at 7440");
        expect((e as Error).message).not.toContain("Nothing of this ladder is left resting");
      });
    });
    test("a rollback that cannot cancel names the rung still resting; a first-rung failure has nothing to undo", async () => {
      const d = desk(1);
      d.client.cancel = async () => { throw new Error("HTTP 500 boom"); };
      await expect(open(series(), d.client)(ladder)).rejects.toThrow("STILL RESTING, cancel them: r1 (HTTP 500 boom)");
      sent.length = 0;
      await expect(open(series(), desk(0).client)(ladder)).rejects.toThrow("ladder rung 1 of 3 at 7400 failed");
      expect(sent).toEqual([]);
    });
    test("a fill during the rollback is protected: the position the cancel left without its stop gets one", async () => {
      const w = desk(1);
      const client = { ...w.client, cancel: async (a: any) => { sent.push({ tool: "cancel", args: a }); w.st.positions = [{ positionId: "p9", asset: "xyz:SP500", positionSide: "short", quantity: "1", entryPrice: "7400", unrealizedPnl: "0" } as any]; return { ok: true as const, orderIds: [], notify: "queued" as const }; } } as unknown as DeskClient;
      await expect(open(series(), client)(ladder)).rejects.toThrow("emergency stop 7490 placed for the short position 1");
      expect(sent.find((x) => x.tool === "reduce")!.args).toMatchObject({ type: "stop_market", triggerPrice: 7490, quantity: 1 });
    });
    test("dry run places nothing and gives the slot back", async () => {
      expect(await open(series(), desk().client, { dry: true })(ladder)).toStartWith("DRY_RUN");
      expect(sent).toEqual([]);
      expect(entries).toBe(0);
    });
    test("replaces on one rung cancels the whole old ladder (and only it) before the new one goes in", async () => {
      const old = [1, 2, 3].flatMap((i) => [
        { orderId: `e${i}`, asset: "xyz:SP500", type: "limit", side: "sell", positionSide: "short", status: "open", quantity: "1", price: String(7400 + i * 5), reduceOnly: false, orderGroupId: `g${i}` },
        { ...leg(`s${i}`, "stop_market", "7490"), orderGroupId: `g${i}` }, { ...leg(`t${i}`, "take_profit_market", "7000"), orderGroupId: `g${i}` },
      ]);
      await open(series(), desk(undefined, [...old, ...xs(shortBracket())]).client, { cfg: { maxEntryDistancePct: 1 } })({ ...ladder, replaces: "7410", grounds: { kind: "stale_distance" } });
      expect(sent.filter((x) => x.tool === "cancel").map((x) => x.args.orderId).sort()).toEqual(["e1", "e2", "e3"]);
      expect(rungs()).toHaveLength(3);
    });
    test("breakeven_at arms ONE plan, bound to the nearest rung's entry order", async () => {
      const store = createBreakevenStore(null);
      const t = makeTools({ client: desk().client, dry: () => false, paused: () => false, journal: () => {}, thesisFile: thesisPath, breakeven: store,
        rules: { cfg: () => cfg, candles: series(), now: () => NOW, blackout: () => null, events: () => [], entriesToday: () => 0, reserveEntry: () => true, releaseEntry: () => {}, lastStopoutAt: () => null, digest: () => null, logEntry: () => {} } }).find((x) => x.name === "open_bracket")!;
      await t.run({ ...ladder, breakeven_at: 7350 });
      expect(Object.values(store.all())).toMatchObject([{ id: "order:r1", orderId: "r1", side: "short", at: 7350 }]);
      await expect(t.run({ ...ladder, breakeven_at: 7405 })).rejects.toThrow("below the entry"); // not on the profit side of the first rung to fill
    });

    describe("in the state and in cancel_order", () => {
      const rungOrders = () => [1, 2, 3].flatMap((i) => [
        { orderId: `e${i}`, asset: "xyz:SP500", type: "limit", side: "sell", positionSide: "short", status: "open", quantity: String(i), price: String(7400 + i * 20), reduceOnly: false, orderGroupId: `g${i}` },
        { ...leg(`s${i}`, "stop_market", "7500"), orderGroupId: `g${i}` }, { ...leg(`t${i}`, "take_profit_market", "7200"), orderGroupId: `g${i}` },
      ]);
      test("get_state shows the rungs as one LADDER line (zone, rungs, avg, shared exits, what has filled), not nine orders", async () => {
        const c = fakeClient({ ...state(), orders: [...rungOrders(), ...xs(shortBracket())] as any });
        const text = await tool(c, false, "get_state")({});
        expect(text).toContain("LADDER xyz:SP500 short zone 7420-7460: 3 rungs resting [7420 x1 id=e1, 7440 x2 id=e2, 7460 x3 id=e3] avg 7446.6667 SL 7500 TP 7200; nothing filled yet");
        expect(text.split("\n").filter((l) => l.startsWith("ORD"))).toHaveLength(3); // only the lone bracket's entry and legs
        const filled = await tool(fakeClient({ ...state(), orders: rungOrders().slice(3) as any, positions: [{ positionId: "p1", asset: "xyz:SP500", positionSide: "short", quantity: "1", entryPrice: "7420", unrealizedPnl: "0" }] }), false, "get_state")({});
        expect(filled).toContain("2 rungs resting [7440 x2 id=e2, 7460 x3 id=e3]");
        expect(filled).toContain("position so far 1 @ 7420");
      });
      test("cancel_order ladder=true cancels every unfilled rung entry (not the legs), drops their breakeven plans, and refuses a non-rung or a lone bracket", async () => {
        const c = fakeClient({ ...state(), orders: [...rungOrders(), ...xs(shortBracket())] as any });
        const store = createBreakevenStore(null);
        store.add({ id: "order:e1", asset: "xyz:SP500", side: "short", at: 7300, orderId: "e1", before: [], failures: 0, nextTryAt: 0 });
        const t = makeTools({ client: c, dry: () => false, paused: () => false, journal: (l) => journal.push(l), thesisFile, breakeven: store }).find((x) => x.name === "cancel_order")!;
        thesisLevels();
        const out = await t.run({ order_id: "e2", ladder: true, grounds: shortHit, reason: "thesis gone" });
        expect(sent.map((x) => x.args.orderId)).toEqual(["e1", "e2", "e3"]);
        expect(JSON.parse(out).cancelled).toEqual(["e1", "e2", "e3"]);
        expect(store.all()).toEqual({});
        expect(journal.at(-1)).toContain("CANCEL LADDER short xyz:SP500 3 rungs [7420, 7440, 7460]");
        await expect(t.run({ order_id: "nope", ladder: true, grounds: shortHit, reason: "t" })).rejects.toThrow("not an unfilled rung of a ladder");
        await expect(t.run({ order_id: "xe1", ladder: true, grounds: shortHit, reason: "t" })).rejects.toThrow("not an unfilled rung of a ladder");
      });
      test("cancelling a ladder takes a part-filled rung's remainder too, and then checks the book: the position it leaves without a stop gets one", async () => {
        const orders = rungOrders().map((o) => (o.orderId === "e1" ? { ...o, status: "partially_filled" } : o)); // rung 1 part-filled: findBrackets leaves it out
        const w = world({ orders: orders as any, positions: [{ positionId: "p1", asset: "xyz:SP500", positionSide: "short", quantity: "1", entryPrice: "7420", unrealizedPnl: "0" }] });
        const t = makeTools({ client: w.client, dry: () => false, paused: () => false, journal: (l) => journal.push(l), thesisFile }).find((x) => x.name === "cancel_order")!;
        thesisLevels();
        const out = await t.run({ order_id: "e2", ladder: true, grounds: shortHit, reason: "thesis gone" });
        expect(sent.filter((x) => x.tool === "cancel").map((x) => x.args.orderId)).toEqual(["e2", "e3", "e1"]);
        expect(w.st.orders).toEqual([]); // the legs went with their entries ...
        expect(out).toContain("emergency stop 7500 placed for the short position 1"); // ... so the position got its own
        expect(sent.find((x) => x.tool === "reduce")!.args).toMatchObject({ type: "stop_market", triggerPrice: 7500, quantity: 1 });
      });
      test("cancelling a ladder in dry run or paused sends nothing and checks nothing", async () => {
        const w = world({ orders: rungOrders() as any });
        const t = makeTools({ client: w.client, dry: () => true, paused: () => false, journal: (l) => journal.push(l), thesisFile }).find((x) => x.name === "cancel_order")!;
        thesisLevels();
        expect(await t.run({ order_id: "e1", ladder: true, grounds: shortHit, reason: "t" })).toStartWith("DRY_RUN");
        expect(sent).toEqual([]);
      });
      test("close_position says what it leaves: entries that have not filled, ladder rungs included", () => {
        const t = makeTools({ client: fakeClient(), dry: () => false, paused: () => false, journal: () => {}, thesisFile }).find((x) => x.name === "close_position")!;
        expect(t.description).toContain("NOT touched");
        expect(t.description).toContain("ladder=true");
      });
    });
  });

  test("the entry slot goes back if the leverage change that precedes the entry fails", async () => {
    const w = world({ orders: shortBracket(), failSet: true });
    await expect(open(series(), w.client)({ ...long, leverage: 30 })).rejects.toThrow("NOT re-placed");
    expect(entries).toBe(0); // reserved, then released
    expect(released).toBe(1);
    expect(sent.filter((x) => x.tool === "bracket")).toEqual([]);
  });

  test("a limit at a thesis level passes, long and short, and counts as an entry", async () => {
    await open()(long);
    await open()({ ...long, side: "short", entry_price: 7250, level: 7250, stop: 7310, take_profit: 7130 }); // a precise level (a single-price row)
    expect(sent).toHaveLength(2);
    expect(entries).toBe(2); // each placed entry holds a slot
  });

  test("market and marketable entries are refused, including the 02:52 market chase at 7365.8", async () => {
    await expect(open()({ ...long, entry_price: undefined })).rejects.toThrow("opening orders must be limit orders");
    await expect(open()({ ...short, entry_price: undefined })).rejects.toThrow("opening orders must be limit orders");
    await expect(open()({ ...long, entry_price: 7000 })).rejects.toThrow("marketable");
    await expect(open()({ ...short, entry_price: 7005 })).rejects.toThrow("only 0.071% from the mid");
    events = [{ t: NOW + 3_600_000, name: "NFP", markets: "indices", pre: false, post: false }]; // the event level below needs one
    const chaseState = { ...state(), mids: { ...state().mids, "xyz:SP500": 7365.8 } };
    const hourHigh = series(7365.8, { m5: () => ({ h: 7371.3, l: 7348.7 }) });
    await expect(open(hourHigh, fakeClient(chaseState))({ ...long, entry_price: undefined, stop: 7346, take_profit: 7430, level: 7371, level_source: "event" })).rejects.toThrow("opening orders must be limit orders");
    // the same long as a limit at a pullback is judged on its merits: 20 of stop is under half the 4h ATR (0.5 x 73.7)
    await expect(open(hourHigh, fakeClient(chaseState))({ ...long, entry_price: 7358, stop: 7338, take_profit: 7418, level: 7358, level_source: "event" })).rejects.toThrow("below 0.5 x the 4h ATR14");
    expect(sent).toEqual([]);
  });

  test("anti-chase: a limit within 0.1% of the last hour's extreme is refused", async () => {
    await expect(open(series(7000, { m5: () => ({ h: 6995 }) }))(long)).rejects.toThrow("within 0.1% of the last hour's high 6995");
    await expect(open(series(7000, { m5: () => ({ l: 7005 }) }))(short)).rejects.toThrow("within 0.1% of the last hour's low 7005");
  });

  test("reward:risk and the 4h-ATR stop floor (long and short)", async () => {
    await expect(open()({ ...long, take_profit: 7080 })).rejects.toThrow("reward:risk is 1.50");
    await expect(open()({ ...short, take_profit: 6930 })).rejects.toThrow("reward:risk is 1.33");
    await expect(open()({ ...long, stop: 6960, take_profit: 7050 })).rejects.toThrow("below 0.5 x the 4h ATR14 70.00 = 35.00");
    await expect(open()({ ...short, stop: 7040, take_profit: 6950 })).rejects.toThrow("below 0.5 x the 4h ATR14");
    await open()({ ...long, stop: 6955, take_profit: 7060 }); // 35 away: at the floor, exactly 2R
    await expect(open(series(), fakeClient(), { cfg: { minRR: 3 } })(long)).rejects.toThrow("below the minimum 3");
  });

  test("the stop floor still sits inside the liquidation buffer", async () => {
    // 40x: the stop may be at most 80% of 1.25% (70) from the entry, the ATR floor with a wide market is 105: no stop satisfies both
    await expect(open(series(7000, { h4: () => ({ h: 7210, l: 6790 }) }))(long)).rejects.toThrow(/ATR|liquidation/);
  });

  test("level anchoring: thesis table, with tolerance", async () => {
    await expect(open()({ ...long, level: 6950 })).rejects.toThrow("not within 0.15% of the level 6950");
    await expect(open()({ ...long, entry_price: 6950, stop: 6890, take_profit: 7070, level: 6950 })).rejects.toThrow("not a price in the THESIS Levels table");
    await open()({ ...long, entry_price: 6985, stop: 6925, take_profit: 7105, level: 6992 }); // 0.1% away from the level: inside the tolerance
    expect(sent).toHaveLength(1);
  });

  test("level anchoring: 4h swings (a pivot low, a pivot high) of the last 20 closed candles", async () => {
    const swings = series(7000, { h4: (i) => (i === 30 ? { l: 6900 } : i === 33 ? { h: 7120 } : {}) });
    await open(swings)({ ...long, entry_price: 6900, stop: 6840, take_profit: 7020, level: 6900, level_source: "4h" });
    await open(swings)({ ...short, entry_price: 7120, stop: 7180, take_profit: 7000, level: 7120, level_source: "4h" });
    await expect(open(swings)({ ...long, entry_price: 6950, stop: 6890, take_profit: 7070, level: 6950, level_source: "4h" })).rejects.toThrow("not a swing high or low of the last 20 closed 4h candles");
    const old = series(7000, { h4: (i) => (i === 5 ? { l: 6900 } : {}) }); // 35 closed bars ago: outside the 20
    await expect(open(old)({ ...long, entry_price: 6900, stop: 6840, take_profit: 7020, level: 6900, level_source: "4h" })).rejects.toThrow("last 20 closed 4h");
    expect(sent).toHaveLength(2);
  });

  test("level anchoring: daily swings of the last 10 closed candles; the forming candle does not count", async () => {
    const d = series(7000, { d1: (i) => (i === 35 ? { l: 6800 } : {}) });
    await open(d)({ ...long, entry_price: 6800, stop: 6740, take_profit: 6920, level: 6800, level_source: "1d" });
    await expect(open(d)({ ...long, entry_price: 6850, stop: 6790, take_profit: 6970, level: 6850, level_source: "1d" })).rejects.toThrow("last 10 closed 1d");
    const forming = async (a: string, iv: string) => (iv === "1d" ? [...bars("1d", 7000, 0.02), { t: Math.floor(NOW / 86_400_000) * 86_400_000, o: 7000, h: 7000, l: 6800, c: 7000 }] : series()(a, iv));
    await expect(open(forming)({ ...long, entry_price: 6800, stop: 6740, take_profit: 6920, level: 6800, level_source: "1d" })).rejects.toThrow("last 10 closed 1d");
  });

  const H_ = (h: number) => h * 3_600_000;
  test("level and level_source are required; an \"event\" level needs a known event for the asset's group", async () => {
    await expect(open()({ ...long, level: undefined })).rejects.toThrow("level and level_source are required");
    await expect(open()({ ...long, level_source: "event", level: 6990 })).rejects.toThrow('level_source "event" needs a known scheduled event for indices');
    const nfp = (t: number, markets = "indices, gold"): EventRec => ({ t, name: "NFP", markets, pre: false, post: false });
    events = [nfp(NOW + 6 * 3_600_000)];
    await open()({ ...long, level_source: "event", level: 6990 });
    await expect(open()({ ...long, level_source: "event", level: 6900 })).rejects.toThrow("not within 0.15%");
    for (const bad of [nfp(NOW + 73 * 3_600_000), nfp(NOW - 3 * 3_600_000), nfp(NOW + H_(1), "oil")]) { events = [bad]; await expect(open()({ ...long, level_source: "event", level: 6990 })).rejects.toThrow('needs a known scheduled event'); }
    events = [nfp(NOW - 3_600_000)]; // an event of the last 2 hours still counts (the post-event retest)
    await open()({ ...long, level_source: "event", level: 6990 });
    events = [nfp(NOW + H_(2), "all markets")];
    await open()({ ...long, level_source: "event", level: 6990 });
  });

  test("daily cap: the fourth entry of the UTC day is refused; a dry run does not use a slot", async () => {
    entries = 3;
    await expect(open()(long)).rejects.toThrow("already 3 new entries today (max 3)");
    entries = 2;
    await open()(long);
    expect(entries).toBe(3);
    entries = 2;
    expect(await open(series(), fakeClient(), { dry: true })(long)).toStartWith("DRY_RUN");
    expect(entries).toBe(2); // the slot went back
    expect(released).toBe(1);
  });

  test("the slot is taken before the order goes out, so two parallel entries cannot both use the last one; a failed send gives it back", async () => {
    entries = 2;
    const both = await Promise.allSettled([open()(long), open()({ ...long, entry_price: 6985, stop: 6925, take_profit: 7105, level: 6992 })]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(entries).toBe(3);
    entries = 0; released = 0;
    const failing = { ...fakeClient(), bracket: async () => { throw new Error("Propr 502"); } } as DeskClient;
    await expect(open(series(), failing)(long)).rejects.toThrow("Propr 502");
    expect(entries).toBe(0);
    expect(released).toBe(1);
  });

  test("cooldown after a stop-out on the same asset only", async () => {
    stopout = NOW - 60 * 60_000;
    await expect(open()(long)).rejects.toThrow("SP500 stopped out 60m ago: no re-entry for 120m");
    stopout = NOW - 121 * 60_000;
    await open()(long);
    stopout = NOW - 60 * 60_000;
    const other = { ...long, asset: "xyz:XYZ100", entry_price: 26900, stop: 26700, take_profit: 27300, level: 26900, level_source: "event" };
    const t = makeTools({ client: fakeClient(), dry: () => false, paused: () => false, journal: () => {}, thesisFile: thesisPath, rules: { cfg: () => cfg, candles: series(27000), now: () => NOW, blackout: () => null, events: () => [{ t: NOW + 3_600_000, name: "NFP", markets: "indices", pre: false, post: false }], entriesToday: () => 0, reserveEntry: () => true, releaseEntry: () => {}, lastStopoutAt: (a) => (a === "xyz:SP500" ? stopout : null), digest: () => null, logEntry: () => {} } }).find((x) => x.name === "open_bracket")!;
    await t.run(other);
    expect(sent.filter((x) => x.tool === "bracket")).toHaveLength(2);
  });

  test("blackout around a scheduled event blocks new entries", async () => {
    blackout = { name: "NFP" };
    await expect(open()(long)).rejects.toThrow("no new entries from 30 minutes before to 15 minutes after NFP");
    expect(sent).toEqual([]);
  });

  test("candles that cannot be fetched refuse the entry", async () => {
    await expect(open(async () => { throw new Error("Hyperliquid candles 500"); })(long)).rejects.toThrow("cannot verify the entry: candles unavailable");
    expect(sent).toEqual([]);
  });
});

describe("confidence score gates and sizes entries", () => {
  const NOW = Date.UTC(2026, 11, 3, 12, 0); // a Thursday: session windows are in the next 24h
  const MS: Record<string, number> = { "5m": 300_000, "4h": 14_400_000, "1d": 86_400_000 };
  const NARR = "NARRATIVE: indices - rate-cut hopes - steady";
  /** Candles around 7000: 5m and 4h/1d ranges as in the entry-rule tests; `trend` makes the closes rise (or fall) so the last close is clear of its EMA20. */
  const mk = (trend: 1 | 0 | -1, mid = 7000) => async (_a: string, iv: string): Promise<Candle[]> => {
    const ms = MS[iv]!, tall = { "5m": 0.001, "4h": 0.01, "1d": 0.02 }[iv]!;
    return Array.from({ length: 40 }, (_, i) => { const c = mid * (1 + (trend * (i - 20) * 5) / 7000); return { t: Math.floor(NOW / ms) * ms - (40 - i) * ms, o: c, h: mid * (1 + tall / 2), l: mid * (1 - tall / 2), c }; });
  };
  const thesisPath = join(mkdtempSync(join(tmpdir(), "thesis-conf-")), "THESIS.md");
  writeFileSync(thesisPath, "## Levels\n| | SP500 | GOLD | BRENT |\n|-|-|-|-|\n| 61.8% | 6992 | 3992 | 63.8 |\n| R | 7012 | | |\n");
  const small = () => ({ ...state({ balance: "10000", totalInitialMargin: "0" }) });
  let logged: EntryRecord[], entries: number, digest: string | null;
  const cfg = { minEntryOffsetPct: 0.1, levelTolerancePct: 0.15, minStopAtr: 0.5, minRR: 2, maxNewEntriesPerDay: 9, reentryCooldownMin: 120, minConfidence: 3, catalystHorizonH: 12, confidenceSize: { 3: 60, 4: 80, 5: 100 } };
  const open = (o: { trend?: 1 | 0 | -1; mid?: number; cfg?: Partial<typeof cfg & { riskLadder: { min: number; max: number }[]; maxEntryDistancePct: number }>; dry?: boolean; client?: DeskClient; outcomes?: number[] /* pnl, newest first */; rungs?: { of: (id: string) => number | null; record: (ids: string[], rung: number) => void } } = {}) => {
    const t = makeTools({
      client: o.client ?? fakeClient(small()), dry: () => o.dry ?? false, paused: () => false, journal: (l) => journal.push(l), thesisFile: thesisPath,
      rules: { rungs: o.rungs, cfg: () => ({ ...cfg, ...o.cfg }), candles: mk(o.trend ?? 0, o.mid), now: () => NOW, blackout: () => null, events: () => [], entriesToday: () => entries, reserveEntry: () => true, releaseEntry: () => {}, lastStopoutAt: () => null, digest: () => digest, logEntry: (e) => void logged.push(e), recentOutcomes: () => (o.outcomes ?? []).map((pnl) => ({ asset: "xyz:SP500", side: "long" as const, pnl: pnl * 500, closedAt: 0 })) },
    }).find((x) => x.name === "open_bracket")!;
    return (i: object) => t.run(i);
  };
  // level 6992 is in the thesis table (point 1); a weekday has session windows (2); the quote (3). 2.33R: no rr point, flat closes: no htf point => 3
  const order = { asset: "xyz:SP500", side: "long", quantity: 40, entry_price: 6990, stop: 6930, take_profit: 7130, level: 6992, level_source: "thesis", confidence: { level: "thesis", catalyst: "sessions", htf: "", narrative: NARR, rr: "" }, reason: "t" };
  const big = { ...order, take_profit: 7170 }; // 3R: + the rr point => 4
  const frac = (n: number) => ({ 3: 0.6, 4: 0.8, 5: 1 })[n as 3 | 4 | 5]!;
  const fullQty = marginQty(10_000, 0, 0.8, 40, 6990, 3); // what the margin cap allows for this account at this price
  beforeEach(() => { logged = []; entries = 0; digest = `${NARR}\n09:00 FOMC minutes`; });

  test("a score under the minimum is refused, with every factor and why", async () => {
    digest = null; // no narrative: level + catalyst = 2
    await expect(open()(order)).rejects.toThrow(/confidence 2\/5 is below the minimum 3: level: yes .*catalyst: yes .*htf: NO .*narrative: NO \(the quote is not \(25\+ chars of\) a current indices NARRATIVE line of the digest\).*rr: NO \(reward:risk 2\.33/);
    expect(sent).toEqual([]);
    digest = `${NARR}\n09:00 FOMC minutes`; // with the quote valid it is 3
    await expect(open({ cfg: { minConfidence: 4 } })(order)).rejects.toThrow("confidence 3/5 is below the minimum 4"); // the minimum is the user's
    await open({ cfg: { minConfidence: 3 } })(order);
    expect(sent).toHaveLength(1);
  });

  test("a made-up narrative quote earns nothing, so the entry falls under the gate", async () => {
    await expect(open()({ ...order, confidence: { ...order.confidence, narrative: "NARRATIVE: gold - safe haven - strengthening" } })).rejects.toThrow("narrative: NO (the quote is not (25+ chars of) a current indices NARRATIVE line of the digest)");
  });

  test("size: 3 -> 60%, 4 -> 80%, 5 -> 100% of the margin-allowed quantity; the order goes out cut to that", async () => {
    const q = { quantity: 60 }; // more than any share allows
    await open()({ ...order, ...q }); // 3
    await open()({ ...big, ...q }); // 4
    await open({ trend: 1 })({ ...big, ...q }); // 5: trending up on 4h and 1d (the closes sit above their EMA20)
    const qty = sent.map((x) => x.args.quantity);
    expect(qty).toEqual([3, 4, 5].map((n) => Math.floor(fullQty * frac(n) * 1000 + 1e-9) / 1000));
    expect(qty[0]).toBeLessThan(qty[1]);
    expect(qty[1]).toBeLessThan(qty[2]);
  });

  test("the result states the score per factor and the cut; a smaller order is left alone", async () => {
    const out = await open()({ ...big, quantity: 60 });
    expect(out).toContain("confidence 4/5 (level yes, catalyst yes, htf NO, narrative yes, rr yes)");
    expect(out).toContain(`size cut from 60 to ${Math.floor(fullQty * 0.8 * 1000 + 1e-9) / 1000} (80% of the margin-allowed size)`);
    sent.length = 0;
    const small2 = await open()({ ...big, quantity: 5 });
    expect(small2).toContain("size 5");
    expect(sent[0]!.args.quantity).toBe(5);
  });

  test("the size shares come from the config map", async () => {
    await open({ cfg: { confidenceSize: { 3: 25, 4: 50, 5: 75 } } })(order);
    expect(sent[0]!.args.quantity).toBe(Math.floor(fullQty * 0.25 * 1000) / 1000);
  });

  test("the score is recorded on the order note, the journal line and the entry log; a dry run records nothing", async () => {
    await open()(big);
    expect(sent[0]!.args.note).toStartWith("[conf 4/5 (level,catalyst,narrative,rr)] t");
    expect(journal.some((l) => l.includes("OPEN long xyz:SP500") && l.includes("[conf 4/5 (level,catalyst,narrative,rr)]"))).toBe(true);
    expect(logged).toEqual([{ orderId: "o1", asset: "xyz:SP500", side: "long", score: 4, factors: "level,catalyst,narrative,rr", qty: Math.floor(fullQty * 0.8 * 1000) / 1000, leverage: 40, at: expect.any(String) }]);
    logged = [];
    expect(await open({ dry: true })(big)).toStartWith("DRY_RUN");
    expect(logged).toEqual([]);
  });

  test("short side: the htf point needs both timeframes below their EMA", async () => {
    const short = { ...order, side: "short", entry_price: 7010, stop: 7070, take_profit: 6830, level: 7011, level_source: "event", confidence: { ...order.confidence } };
    writeFileSync(thesisPath, "## Levels\n| | SP500 |\n|-|-|\n| R | 7012 |\n");
    try {
      const cfgLow = { minConfidence: 1 };
      const withEvents = (trend: 1 | 0 | -1) => {
        const t = makeTools({ client: fakeClient(small()), dry: () => false, paused: () => false, journal: () => {}, thesisFile: thesisPath, rules: { cfg: () => ({ ...cfg, ...cfgLow }), candles: mk(trend), now: () => NOW, blackout: () => null, events: () => [{ t: NOW + 3_600_000, name: "NFP", markets: "indices", pre: false, post: false }], entriesToday: () => 0, reserveEntry: () => true, releaseEntry: () => {}, lastStopoutAt: () => null, digest: () => digest, logEntry: (e) => void logged.push(e) } }).find((x) => x.name === "open_bracket")!;
        return (i: object) => t.run(i);
      };
      expect(await withEvents(-1)(short)).toContain("htf yes"); // falling closes: a short is with the trend
      expect(await withEvents(1)(short)).toContain("htf NO");
    } finally { writeFileSync(thesisPath, "## Levels\n| | SP500 | GOLD | BRENT |\n|-|-|-|-|\n| 61.8% | 6992 | 3992 | 63.8 |\n| R | 7012 | | |\n"); }
  });

  test("short side sizing: the same shares, priced at the short's entry", async () => {
    const short = { ...order, side: "short", entry_price: 7010, stop: 7070, take_profit: 6830, level: 7012, quantity: 60 }; // 3R; level 7012 is in the thesis table
    const short5 = open({ trend: -1 });
    await open()(short); // level, catalyst, narrative, rr = 4 (flat closes: no htf)
    await short5(short); // falling closes: htf too = 5
    const dec = (frac: number) => Math.floor(marginQty(10_000, 0, 0.8, 40, 7010, 3) * frac * 1000 + 1e-9) / 1000;
    expect(sent.map((x) => x.args.quantity)).toEqual([dec(0.8), dec(1)]);
    expect(sent.map((x) => x.args.side)).toEqual(["short", "short"]);
    expect(logged.map((e) => [e.side, e.score])).toEqual([["short", 4], ["short", 5]]);
  });

  test("sizes round down to the market's own size tick: GOLD 4 decimals, BRENT 2", async () => {
    const gold = { asset: "xyz:GOLD", side: "long", quantity: 100, entry_price: 3990, stop: 3930, take_profit: 4170, level: 3992, level_source: "thesis", confidence: { ...order.confidence, narrative: "NARRATIVE: gold - real yields falling - strengthening" }, reason: "t" };
    digest = "NARRATIVE: gold - real yields falling - strengthening\nNARRATIVE: oil - opec cut talk - fading";
    await open({ mid: 4000 })(gold); // level, catalyst (a session window moves gold), narrative (a gold line), 3R rr = 4
    const g = Math.floor(marginQty(10_000, 0, 0.8, 20, 3990, 4) * 0.8 * 10_000 + 1e-9) / 10_000;
    expect(sent[0]!.args.quantity).toBe(g);
    expect(String(g).split(".")[1]!.length).toBeLessThanOrEqual(4);
    const brent = { ...gold, quantity: 2000, asset: "xyz:BRENTOIL", entry_price: 63.8, stop: 63.2, take_profit: 65.6, level: 63.8, confidence: { ...gold.confidence, narrative: "NARRATIVE: oil - opec cut talk - fading" } };
    await open({ mid: 64 })(brent);
    const b = Math.floor(marginQty(10_000, 0, 0.8, 10, 63.8, 2) * 0.8 * 100 + 1e-9) / 100;
    expect(sent[1]!.args.quantity).toBe(b);
    expect(String(b).split(".")[1]?.length ?? 0).toBeLessThanOrEqual(2);
    expect(Number.isInteger(Math.round(b * 100 * 1e6) / 1e6)).toBe(true);
  });

  test("a gold entry cannot lean on an indices narrative or an indices event", async () => {
    const gold = { asset: "xyz:GOLD", side: "long", quantity: 1, entry_price: 3990, stop: 3930, take_profit: 4170, level: 3992, level_source: "thesis", confidence: { ...order.confidence }, reason: "t" }; // the quote is the indices line
    await expect(open({ mid: 4000, cfg: { minConfidence: 4 } })(gold)).rejects.toThrow(/narrative: NO \(the quote is not \(25\+ chars of\) a current gold NARRATIVE line/);
  });

  test("an allowed size under one tick refuses the entry", async () => {
    await expect(open({ client: fakeClient(state({ balance: "10000", totalInitialMargin: "7999.99" })) })(order)).rejects.toThrow("allows no size");
  });

  describe("risk ladder", () => {
    const ladder = [{ min: 5, max: 8 }, { min: 5, max: 8 }, { min: 10, max: 12 }, { min: 15, max: 18 }, { min: 25, max: 35 }]; // SP500 entries get +1 rung (index focus), so R3 holds the band a 3/5 entry used to get at R2
    const units = (pct: number) => (pct / 100) * 10_000 / 60; // entry 6990, stop 6930: 60 a unit
    const up = (pct: number) => Math.ceil(units(pct) * 1000 - 1e-9) / 1000, down = (pct: number) => Math.floor(units(pct) * 1000 + 1e-9) / 1000;
    const cap = (frac: number) => Math.floor(fullQty * frac * 1000 + 1e-9) / 1000;
    const steps = [1, 2, 3, 4, 5].map((n) => ({ min: n, max: n + 0.5 })); // rung n = n% of equity: small enough that no cap gets in the way
    const rungOf = (out: string) => out.match(/rung (R\d) of 5/)![1];

    test("a small order is raised to the rung's minimum risk", async () => {
      const out = await open({ cfg: { riskLadder: ladder } })({ ...order, quantity: 5 }); // 3/5 -> R2, +1 index focus -> R3: 10-12% of 10K at 60 a unit
      expect(sent[0]!.args.quantity).toBe(up(10));
      expect(out).toContain(`rung R3 of 5 (base 3/5 -> R2; +1 index focus): risk band 10-12% of equity, size raised from 5 to ${up(10)} to risk at least 10% of equity`);
      expect(up(10) * 60).toBeGreaterThanOrEqual(1_000);
      expect(journal.some((l) => l.includes("OPEN long xyz:SP500") && l.includes("RUNG R3 of 5 (base 3/5 -> R2; +1 index focus) risk 10-12% of equity"))).toBe(true);
      expect(sent[0]!.args.note).toStartWith("[conf 3/5 (level,catalyst,narrative) R3] t");
    });

    test("an oversized order is cut to the rung's maximum risk", async () => {
      const out = await open({ cfg: { riskLadder: ladder } })({ ...order, quantity: 60 }); // 3/5: cut to 60% of the margin room (27.47), still over the 12% max (20)
      expect(sent[0]!.args.quantity).toBe(down(12));
      expect(out).toContain(`size cut from 60 to ${cap(0.6)} (60% of the margin-allowed size) rung R3 of 5`);
      expect(out).toContain(`cut from ${cap(0.6)} to ${down(12)} to risk at most 12% of equity`);
      expect(down(12) * 60).toBeLessThanOrEqual(1_200);
    });

    test("an order inside the band is left alone; the raise stops at the margin-allowed size and says so", async () => {
      const out = await open({ cfg: { riskLadder: ladder } })({ ...order, quantity: 18 }); // the R3 band is 16.67 to 20 units
      expect(sent[0]!.args.quantity).toBe(18);
      expect(out).toContain("size 18 kept");
      const capped = await open({ trend: 1, cfg: { riskLadder: [...ladder.slice(0, 4), { min: 50, max: 60 }] } })({ ...big, quantity: 5 }); // 5/5 -> R5 wants $5K = 83.3 units; the margin allows less
      expect(sent[1]!.args.quantity).toBe(cap(1));
      expect(capped).toContain(`capped at ${cap(1)} by the margin and notional limits`);
    });

    test("without a ladder in the config nothing is raised or cut", async () => {
      await open()({ ...big, quantity: 5 });
      expect(sent[0]!.args.quantity).toBe(5);
    });

    test("the catalyst and 3R points lift the base rung by one", async () => {
      expect(rungOf(await open({ cfg: { riskLadder: steps } })({ ...big, quantity: 1 }))).toBe("R5"); // 4/5: base R3, +1 catalyst and 3R, +1 index focus
    });

    test("a win streak lifts the rung when the entry has evidence, and does not without it", async () => {
      expect(rungOf(await open({ cfg: { riskLadder: steps } })({ ...order, quantity: 1 }))).toBe("R3"); // 3/5 with the catalyst point, no history: base R2, +1 index focus
      const lifted = await open({ cfg: { riskLadder: steps }, outcomes: [30, 12, -5] })({ ...order, quantity: 1 }); // two wins in a row: +2
      expect(rungOf(lifted)).toBe("R5");
      expect(lifted).toContain("+2 win streak 2");
      expect(sent[1]!.args.quantity).toBe(up(5));
      digest = null; // no narrative: 2/5 (level, catalyst), under the score the win bonus needs
      const flat = await open({ cfg: { riskLadder: steps, minConfidence: 0 }, outcomes: [30, 12] })({ ...order, quantity: 1 });
      expect(rungOf(flat)).toBe("R2"); // base R1, +1 index focus
      expect(flat).not.toContain("win streak");
    });

    test("losses do not lower the rung", async () => {
      const after = await open({ cfg: { riskLadder: steps }, outcomes: [-8, -3] })({ ...order, quantity: 1 });
      expect(rungOf(after)).toBe("R3"); // base R2, +1 index focus
      expect(after).not.toContain("two losses");
      expect(sent[0]!.args.quantity).toBe(up(3));
      expect(rungOf(await open({ cfg: { riskLadder: steps }, outcomes: [-8, -3, -1, -9, -2] })({ ...order, quantity: 1 }))).toBe("R3");
    });

    test("an index entry gets +1 rung, shown as index focus; gold and oil do not", async () => {
      const idx = await open({ cfg: { riskLadder: steps } })({ ...order, quantity: 1 });
      expect(idx).toContain("+1 index focus");
      const gold = { asset: "xyz:GOLD", side: "long", quantity: 1, entry_price: 3990, stop: 3930, take_profit: 4170, level: 3992, level_source: "thesis", confidence: { ...order.confidence, narrative: "NARRATIVE: gold - real yields falling - strengthening" }, reason: "t" };
      digest = "NARRATIVE: gold - real yields falling - strengthening";
      const g = await open({ mid: 4000, cfg: { riskLadder: steps } })(gold); // 4/5: base R3, +1 catalyst and 3R
      expect(rungOf(g)).toBe("R4");
      expect(g).not.toContain("index focus");
    });

    test("a ladder-mode entry is sized as a total, with the risk taken at its weighted average price", async () => {
      const zone = { ...order, mode: "ladder", entry_price: undefined, zone_from: 6992, zone_to: 6975, rungs: 3, distribution: "equal", level: 6992, quantity: 60, stop: 6930, take_profit: 7125 }; // 3/5: R3, max 12%
      const out = await open({ cfg: { riskLadder: ladder } })(zone);
      const total = sent.reduce((x, c) => x + c.args.quantity, 0), avg = sent.reduce((x, c) => x + c.args.quantity * c.args.entryPrice, 0) / total;
      expect(total * (avg - 6930)).toBeLessThanOrEqual(0.12 * 10_000 + 1e-6);
      expect(out).toContain("rung R3 of 5");
    });
  });

  describe("margin reclaim", () => {
    const ladder = [{ min: 5, max: 8 }, { min: 5, max: 8 }, { min: 10, max: 12 }, { min: 15, max: 18 }, { min: 25, max: 35 }]; // SP500 entries get +1 rung, so R3 holds the band a 3/5 entry used to get at R2
    const wantQty = Math.ceil(((10 / 100) * 10_000 / 60) * 1000 - 1e-9) / 1000; // 3/5 -> R2, +1 index focus -> R3: 10% of 10K at 60 a unit
    /** A resting limit entry with its stop and take profit, as the desk lists it. */
    const rest = (id: string, asset: string, side: "long" | "short", qty: number, price: number): State["orders"] => {
      const group = `g-${id}`, open = side === "long" ? "buy" : "sell", close = side === "long" ? "sell" : "buy", stop = side === "long" ? price * 0.98 : price * 1.02, tp = side === "long" ? price * 1.05 : price * 0.95;
      return [
        { orderId: id, type: "limit", side: open, positionSide: side, status: "open", asset, quantity: String(qty), price: String(price), reduceOnly: false, orderGroupId: group },
        { orderId: `${id}-sl`, type: "stop_market", side: close, positionSide: side, status: "open", asset, quantity: String(qty), triggerPrice: String(stop), reduceOnly: true, orderGroupId: group },
        { orderId: `${id}-tp`, type: "take_profit_market", side: close, positionSide: side, status: "open", asset, quantity: String(qty), triggerPrice: String(tp), reduceOnly: true, orderGroupId: group },
      ];
    };
    // 7900 of the 8000 margin cap used, by a WTI buy (10x: 2995) and a gold sell (20x: 2004) resting near the price
    const book = () => [...rest("cl1", "xyz:CL", "long", 500, 59.9), ...rest("g1", "xyz:GOLD", "short", 10, 4008)];
    const MARGIN: Record<string, number> = { cl1: 2995, g1: 2004 };
    /** A desk whose book and used margin follow the cancels. */
    const desk = () => {
      const gone = new Set<string>(), base = small();
      const client = {
        ...fakeClient(),
        state: async () => ({ ...base, account: { ...base.account, totalInitialMargin: String(7900 - [...gone].reduce((x, id) => x + (MARGIN[id] ?? 0), 0)) }, orders: book().filter((o) => !gone.has(o.orderId) && !gone.has(o.orderId.replace(/-(sl|tp)$/, ""))) }),
        cancel: async (args: any) => (sent.push({ tool: "cancel", args }), gone.add(args.orderId), { ok: true as const, orderIds: [], notify: "queued" as const }),
      } as DeskClient;
      return client;
    };
    const cancels = () => sent.filter((c) => c.tool === "cancel").map((c) => c.args.orderId).sort();
    let recorded: [string[], number][];
    beforeEach(() => { recorded = []; });
    const rungs = (known: Record<string, number> = {}) => ({ of: (id: string) => known[id] ?? null, record: (ids: string[], r: number) => void recorded.push([ids, r]) });

    test("a higher-rung entry cancels the lower-rung and unranked resting entries, journals it, and sizes larger than without", async () => {
      const without = await open({ client: desk(), cfg: { riskLadder: ladder } })({ ...order, quantity: 5 });
      const small1 = sent.find((c) => c.tool === "bracket")!.args.quantity;
      expect(without).not.toContain("reclaimed");
      sent.length = 0; journal.length = 0;
      const out = await open({ client: desk(), cfg: { riskLadder: ladder }, rungs: rungs({ cl1: 1 }) })({ ...order, quantity: 5 }); // CL at R1 (below R3), gold has no recorded rung
      expect(cancels()).toEqual(["cl1", "g1"]);
      const qty = sent.find((c) => c.tool === "bracket")!.args.quantity;
      expect(qty).toBe(wantQty);
      expect(qty).toBeGreaterThan(small1);
      expect(journal.filter((l) => l.startsWith("RECLAIM cancel"))).toEqual([
        expect.stringMatching(/^RECLAIM cancel xyz:GOLD short 1 order\(s\) Rnone 0\.\d+% from price, freed ~\$2004 for xyz:SP500 R3$/),
        expect.stringMatching(/^RECLAIM cancel xyz:CL long 1 order\(s\) R1 0\.\d+% from price, freed ~\$2995 for xyz:SP500 R3$/),
      ]);
      expect(out).toContain("margin reclaimed for this R3 entry");
      expect(out).toContain("xyz:CL long 1 order(s)");
      expect(recorded).toEqual([[["o1"], 3]]); // the placed entry keeps its rung
    });

    test("a resting entry at an equal or higher rung, near the price, is protected", async () => {
      const out = await open({ client: desk(), cfg: { riskLadder: ladder }, rungs: rungs({ cl1: 3, g1: 4 }) })({ ...order, quantity: 5 });
      expect(cancels()).toEqual([]);
      expect(journal.some((l) => l.startsWith("RECLAIM"))).toBe(false);
      expect(out).not.toContain("reclaimed");
      expect(sent.find((c) => c.tool === "bracket")!.args.quantity).toBeLessThan(wantQty); // sized to the little margin there is
    });

    test("a stale resting entry is taken when its rung is equal or lower, and kept when its rung is higher", async () => {
      await open({ client: desk(), cfg: { riskLadder: ladder, maxEntryDistancePct: 0.1 }, rungs: rungs({ cl1: 3, g1: 5 }) })({ ...order, quantity: 5 }); // both rest about 0.17% to 0.2% away, over the 0.1% setting
      expect(cancels()).toEqual(["cl1"]);
    });

    test("a dry run cancels nothing, journals what it would, and sizes as if nothing was freed", async () => {
      const out = await open({ client: desk(), dry: true, cfg: { riskLadder: ladder }, rungs: rungs() })({ ...order, quantity: 5 });
      expect(sent).toEqual([]);
      expect(journal.filter((l) => l.startsWith("RECLAIM (dry) would cancel"))).toHaveLength(2);
      expect(out).toStartWith("DRY_RUN: not sent");
      expect(out).toContain("would be reclaimed");
      expect(recorded).toEqual([]); // nothing placed, no rung kept
    });

    test("a cancel that fails is journaled and the entry sizes to the margin there is", async () => {
      const client = { ...desk(), cancel: async () => { throw new Error("desk busy"); } } as DeskClient;
      const out = await open({ client, cfg: { riskLadder: ladder }, rungs: rungs() })({ ...order, quantity: 5 });
      expect(journal.filter((l) => l.startsWith("RECLAIM FAILED cancel"))).toHaveLength(2);
      expect(out).not.toContain("reclaimed");
      expect(sent.find((c) => c.tool === "bracket")!.args.quantity).toBeLessThan(wantQty);
    });

    test("no rung map, no reclaim; no risk ladder, no reclaim", async () => {
      await open({ client: desk(), cfg: { riskLadder: ladder } })({ ...order, quantity: 5 });
      await open({ client: desk(), rungs: rungs() })({ ...order, quantity: 5 });
      expect(cancels()).toEqual([]);
    });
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

describe("decline_required: the code checks what it can, the rest is marked unverified", () => {
  const NOW = Date.UTC(2026, 11, 3, 12, 0);
  const vol: Duty = { trigger: "vol", asset: "xyz:SP500", dir: "up", reason: "r" }, ev: Duty = { trigger: "event", asset: "xyz:SP500", reason: "US CPI (indices) at 2026-12-03T13:30Z" };
  const cfg = { minEntryOffsetPct: 0.1, levelTolerancePct: 0.15, minStopAtr: 0.5, minRR: 2, maxNewEntriesPerDay: 3, reentryCooldownMin: 120, minConfidence: 0, catalystHorizonH: 24, confidenceSize: { 3: 60, 4: 80, 5: 100 } };
  const make = (o: { duties?: Duty[]; state?: State; blackout?: boolean; entries?: number; stopout?: number | null; regime?: "quiet" | "active"; quietEntries?: boolean; bias?: "long" | "short" | "flat" | null } = {}) => {
    const duties = createDutyRun(o.duties ?? [vol]);
    const t = makeTools({
      client: fakeClient(o.state), dry: () => false, paused: () => false, journal: (l) => journal.push(l), thesisFile, duties,
      rules: { cfg: () => ({ ...cfg, quietEntries: o.quietEntries ?? true }), regime: () => o.regime ?? "active", bias: () => o.bias ?? null, now: () => NOW, blackout: () => (o.blackout ? { name: "CPI" } : null), events: () => [], entriesToday: () => o.entries ?? 0, reserveEntry: () => true, releaseEntry: () => {}, lastStopoutAt: () => o.stopout ?? null, digest: () => null, logEntry: () => {} },
    }).find((x) => x.name === "decline_required");
    return { duties, run: (i: object) => t!.run({ trigger: "vol", asset: "xyz:SP500", check: "blackout", detail: "d", ...i }) };
  };
  const pos = (side: "long" | "short") => ({ ...state(), positions: [{ positionId: "p", asset: "xyz:SP500", positionSide: side, quantity: "1", entryPrice: "7000", unrealizedPnl: "0" }] as any });
  const resting = (side: "buy" | "sell") => ({ ...state(), orders: [{ orderId: "x", asset: "xyz:SP500", type: "limit", side, positionSide: side === "buy" ? "long" : "short", status: "open", quantity: "1", price: "6900", reduceOnly: false }] as any });

  test("the tool exists only for a tick with duties", () => {
    expect(makeTools({ client: fakeClient(), dry: () => false, paused: () => false, journal: () => {}, thesisFile }).some((t) => t.name === "decline_required")).toBe(false);
    expect(make().run).toBeDefined();
  });
  test("a duty that is not in this tick is refused", async () => {
    await expect(make().run({ asset: "xyz:GOLD" })).rejects.toThrow("no vol duty for xyz:GOLD");
    await expect(make().run({ trigger: "event" })).rejects.toThrow("no event duty for xyz:SP500");
  });
  test("blackout: false when none is active (also at an event's T-90), true inside one", async () => {
    await expect(make().run({})).rejects.toThrow("blackout is not true");
    await expect(make({ duties: [ev] }).run({ trigger: "event" })).rejects.toThrow("blackout is not true: no scheduled event blackout is active now");
    const ok = make({ blackout: true });
    expect(await ok.run({ detail: "CPI in 20m" })).toContain("verified");
    expect(journal).toContain("VOL DECLINED xyz:SP500 blackout (verified): CPI in 20m");
    expect(ok.duties.outcome(vol)).toBe("declined");
  });
  test("entry_limit_reached needs the day's entries used up", async () => {
    await expect(make({ entries: 2 }).run({ check: "entry_limit_reached" })).rejects.toThrow("2 of 3 entries used today");
    expect(await make({ entries: 3 }).run({ check: "entry_limit_reached" })).toContain("verified");
  });
  test("reentry_cooldown needs a stop-out inside the cooldown", async () => {
    await expect(make().run({ check: "reentry_cooldown" })).rejects.toThrow("no stop-out");
    await expect(make({ stopout: NOW - 200 * 60_000 }).run({ check: "reentry_cooldown" })).rejects.toThrow("no stop-out");
    expect(await make({ stopout: NOW - 30 * 60_000 }).run({ check: "reentry_cooldown" })).toContain("verified");
  });
  test("quiet_regime needs a quiet asset AND quietEntries off", async () => {
    await expect(make({ regime: "quiet", quietEntries: true }).run({ check: "quiet_regime" })).rejects.toThrow("allowed in the settings");
    await expect(make({ regime: "active", quietEntries: false }).run({ check: "quiet_regime" })).rejects.toThrow("not in the quiet regime");
    expect(await make({ regime: "quiet", quietEntries: false }).run({ check: "quiet_regime" })).toContain("verified");
  });
  test("already_positioned: a position or resting entry in the move's direction (the thesis side for an event)", async () => {
    const claim = { check: "already_positioned" };
    await expect(make().run(claim)).rejects.toThrow("no long position or resting long entry");
    await expect(make({ state: pos("short") }).run(claim)).rejects.toThrow("not true"); // against an up move
    await expect(make({ state: resting("sell") }).run(claim)).rejects.toThrow("not true");
    expect(await make({ state: pos("long") }).run(claim)).toContain("verified");
    expect(await make({ state: resting("buy") }).run(claim)).toContain("verified");
    const e = { trigger: "event", check: "already_positioned" };
    await expect(make({ duties: [ev], state: pos("long"), bias: "short" }).run(e)).rejects.toThrow("not true");
    expect(await make({ duties: [ev], state: pos("short"), bias: "short" }).run(e)).toContain("verified");
    expect(await make({ duties: [ev], state: resting("sell"), bias: null }).run(e)).toContain("verified"); // no directional bias: any side
  });
  test("margin_full: no room for one size tick at the target leverage", async () => {
    await expect(make().run({ check: "margin_full" })).rejects.toThrow("margin room for at least one size tick at 40x");
    expect(await make({ state: state({ totalInitialMargin: "40000" }) }).run({ check: "margin_full" })).toContain("verified"); // 80% of 50k is used up
  });
  test("the judgment checks are accepted and marked unverified", async () => {
    for (const check of ["no_valid_level", "bias_against_move", "stop_beyond_liquidation"] as const) {
      journal = [];
      const m = make();
      expect(await m.run({ check, detail: "no level near" })).toContain("unverified");
      expect(journal).toEqual([`VOL DECLINED xyz:SP500 ${check} (unverified): no level near`]);
      expect(m.duties.declined.get("vol|xyz:SP500")).toEqual({ check, detail: "no level near", verified: false });
    }
  });
  test("open_bracket marks the asset entered; a refused one does not", async () => {
    const duties = createDutyRun([vol]);
    const run = (i: object) => makeTools({ client: fakeClient(), dry: () => false, paused: () => false, journal: () => {}, thesisFile, duties }).find((x) => x.name === "open_bracket")!.run(i);
    await expect(run({ ...bracket, quantity: 1.0001 })).rejects.toThrow();
    expect(duties.outcome(vol)).toBe("ignored");
    await run({ ...bracket, entry_price: 7010 });
    expect(duties.outcome(vol)).toBe("entered");
    expect(createDutyRun([ev]).outcome(ev)).toBe("ignored");
  });
});
