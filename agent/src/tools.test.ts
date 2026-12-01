import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type DeskClient, type State } from "../../client/src/index";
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
  mids: { "xyz:SP500": 7000, "xyz:XYZ100": 27000 },
});

function fakeClient(s: State = state()): DeskClient {
  const rec = (tool: string) => async (args: any) => (sent.push({ tool, args }), { ok: true as const, orderIds: ["o1"], notify: "queued" as const });
  return { state: async () => s, bracket: rec("bracket"), reduce: rec("reduce"), moveStop: rec("moveStop"), close: rec("close"), cancel: rec("cancel") } as DeskClient;
}

const tool = (client: DeskClient, dry: boolean, name: string, paused = false) => {
  const t = makeTools({ client, dry: () => dry, paused: () => paused, journal: (l) => journal.push(l), thesisFile }).find((x) => x.name === name)!;
  return (input: object) => t.run(input);
};
const bracket = { asset: "xyz:SP500", side: "long", quantity: 1, stop: 6900, take_profit: 7200, reason: "t" };

beforeEach(() => {
  fetched = []; journal = []; sent = [];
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
    expect(sent).toEqual([{ tool: "bracket", args: { asset: "xyz:SP500", side: "long", quantity: 1, stop: 6900, takeProfit: 7200, entryPrice: 7010, note: "t" } }]);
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
        : Response.json(state());
    }) as unknown as typeof fetch;
    const client = createClient({ baseUrl: "https://desk.test", password: "pw" });
    for (const [name, input] of calls) await tool(client, true, name)(input);
    expect(paths.filter((p) => p !== "/api/login" && p !== "/api/state")).toEqual([]);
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
