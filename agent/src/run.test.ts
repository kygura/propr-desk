import { expect, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import { DEFAULT_CONFIG } from "../../backend/src/schema";
import { runModel, runTier, type Pay } from "./run";

const usage = { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const msg = (model: string, content: any[], stop = "end_turn") => ({ model, content, stop_reason: stop, usage });
const call = (name: string, input: object) => ({ type: "tool_use", id: "t1", name, input });

/** A fake SDK: every toolRunner() call is recorded and yields the next scripted run's messages. */
function fake(scripts: any[][]) {
  const requests: any[] = [];
  let consumed = 0;
  const anthropic = { beta: { messages: { toolRunner: (p: any) => {
    requests.push(p);
    const script = scripts[requests.length - 1] ?? [];
    return (async function* () { for (const m of script) { consumed++; yield m; } })();
  } } } } as unknown as Anthropic;
  return { anthropic, requests, consumed: () => consumed };
}
const ALL_TOOLS = ["get_state", "get_candles", "open_bracket", "reduce_position", "move_stop", "close_position", "cancel_order", "set_leverage", "update_thesis", "write_journal", "set_breakeven"];
const tiers = (anthropic: Anthropic, tier: "senior" | "manager", extra: object = {}) => {
  const paid: [string, number][] = [], lines: string[] = [];
  const pay: Pay = (model, u) => (paid.push([model, u.input_tokens]), 0);
  const run = runTier(anthropic, {
    tier, cfg: { ...DEFAULT_CONFIG, deciderModel: "claude-opus-5-5", managerModel: "claude-sonnet-5-5" }, system: "SYS", header: "HEADER\n", pay, journal: (l) => void lines.push(l),
    state: {} as any, tools: (seed) => ALL_TOOLS.map((name) => ({ name, seeded: !!seed })), seniorExtra: [{ name: "web_search" }], ...extra,
  });
  return { run, paid, lines };
};

test("a HARD escalation goes straight to the senior model, with its effort, 4 turns and no escalate tool", async () => {
  const f = fake([[msg("claude-opus-5-5", [{ type: "text", text: "done" }])]]);
  const t = tiers(f.anthropic, "senior");
  const r = await t.run;
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]).toMatchObject({ model: "claude-opus-5-5", max_iterations: 4, output_config: { effort: "medium" } });
  expect(f.requests[0].tools.map((x: any) => x.name)).toEqual([...ALL_TOOLS, "web_search"]);
  expect(f.requests[0].messages[0].content).toBe("HEADER\nDecide now.");
  expect(r.final?.stop_reason).toBe("end_turn");
  expect(t.paid).toEqual([["claude-opus-5-5", 100]]);
});

test("a SOFT escalation runs the manager (Sonnet, medium, 3 turns, with escalate_to_senior and the manager note)", async () => {
  const f = fake([[msg("claude-sonnet-5-5", [{ type: "text", text: "held" }])]]);
  const r = await tiers(f.anthropic, "manager", { advisor: false }).run;
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]).toMatchObject({ model: "claude-sonnet-5-5", max_iterations: 3, output_config: { effort: "medium" } });
  expect(f.requests[0].tools.map((x: any) => x.name)).toEqual(["get_state", "get_candles", "reduce_position", "move_stop", "close_position", "cancel_order", "write_journal", "set_breakeven", "escalate_to_senior"]); // no open_bracket, no update_thesis, no set_leverage, no live web
  expect(f.requests[0].messages[0].content).toContain("cannot open positions or edit the thesis");
  expect(f.requests[0].messages[0].content).toContain("first-line manager");
  expect(r.handoff).toBeUndefined();
});

test("escalate_to_senior ends the manager's run and starts the senior with the manager's reason prepended", async () => {
  const f = fake([
    [msg("claude-sonnet-5-5", [call("escalate_to_senior", { reason: "price broke 7100, wants a flip" })], "tool_use"), msg("claude-sonnet-5-5", [{ type: "text", text: "never reached" }])],
    [msg("claude-opus-5-5", [{ type: "text", text: "flipped" }])],
  ]);
  const t = tiers(f.anthropic, "manager");
  const r = await t.run;
  expect(f.requests.map((q) => q.model)).toEqual(["claude-sonnet-5-5", "claude-opus-5-5"]);
  expect(f.consumed()).toBe(2); // the manager's second message was never pulled
  expect(f.requests[1].messages[0].content).toContain("The manager handed this to you: price broke 7100, wants a flip");
  expect(f.requests[1].messages[0].content).toContain("call get_state first");
  expect(f.requests[1].tools.map((x: any) => x.name)).toEqual([...ALL_TOOLS, "web_search"]); // the senior has everything and no escalate tool
  expect(f.requests[1].tools.filter((x: any) => "seeded" in x).every((x: any) => x.seeded === false)).toBe(true); // the seed state may be stale after the manager
  expect(t.lines).toEqual(["MANAGER escalated to senior: price broke 7100, wants a flip"]);
  expect(t.paid.map((p) => p[0])).toEqual(["claude-sonnet-5-5", "claude-opus-5-5"]); // both runs are paid at their own prices
  expect(r.iterations).toBe(2);
  expect(r.final?.content[0]).toMatchObject({ text: "flipped" });
  expect(r.handoff).toBeUndefined();
});

test("without a handoff the manager's own result stands and the senior never runs", async () => {
  const f = fake([[msg("claude-sonnet-5-5", [call("update_thesis", {})], "tool_use"), msg("claude-sonnet-5-5", [{ type: "text", text: "ok" }])]]);
  const r = await tiers(f.anthropic, "manager").run;
  expect(f.requests).toHaveLength(1);
  expect(r.thesisUpdates).toBe(1);
  expect(r.iterations).toBe(2);
});

test("a fallback model is paid at the price of the model that really ran", async () => {
  const f = fake([[msg("claude-sonnet-5-5-20260101", [{ type: "text", text: "x" }])]]);
  const paid: string[] = [];
  await runModel(f.anthropic, { model: "claude-opus-5-5", effort: "medium", maxTurns: 4, system: "s", user: "u", tools: [], pay: (m) => (paid.push(m), 0) });
  expect(paid).toEqual(["claude-sonnet-5-5"]);
});

test("the senior takes over only if the budget still allows it; otherwise the case stays with the manager", async () => {
  const f = fake([[msg("claude-sonnet-5-5", [call("escalate_to_senior", { reason: "wants a flip" })], "tool_use")]]);
  const t = tiers(f.anthropic, "manager", { canHandOff: () => false });
  const r = await t.run;
  expect(f.requests).toHaveLength(1); // no senior run
  expect(t.lines).toEqual(["MANAGER wanted to escalate (wants a flip) but the budget no longer allows it"]);
  expect(r.handoff).toBeUndefined();
});

test("the manager gets the senior model as advisor: one use, capped advice, the advisor beta, and the advisor note", async () => {
  const f = fake([[msg("claude-sonnet-5-5", [{ type: "text", text: "held" }])]]);
  await tiers(f.anthropic, "manager", { advisor: true }).run;
  const q = f.requests[0];
  expect(q.tools.at(-1)).toEqual({ type: "advisor_20260301", name: "advisor", model: "claude-opus-5-5", max_uses: 1, max_tokens: 1200 });
  expect(q.tools.at(-2).name).toBe("escalate_to_senior");
  expect(q.betas).toContain("advisor-tool-2026-03-01");
  expect(q.betas).toContain("server-side-fallback-2026-07-01");
  expect(q.messages[0].content).toContain("call advisor before you act");
  expect(q.messages[0].content).toContain("Call escalate_to_senior only for what you cannot do");
});

test("no advisor when it is switched off or both tiers run the same model; the senior never gets one", async () => {
  const off = fake([[msg("claude-sonnet-5-5", [{ type: "text", text: "x" }])]]);
  await tiers(off.anthropic, "manager", { advisor: false }).run;
  expect(off.requests[0].tools.some((t: any) => t.name === "advisor")).toBe(false);
  expect(off.requests[0].betas).not.toContain("advisor-tool-2026-03-01");
  const same = fake([[msg("claude-sonnet-5-5", [{ type: "text", text: "x" }])]]);
  await runTier(same.anthropic, { tier: "manager", cfg: { ...DEFAULT_CONFIG, deciderModel: "claude-sonnet-5-5", managerModel: "claude-sonnet-5-5" }, system: "S", header: "H\n", pay: () => 0, journal: () => {}, state: {} as any, tools: () => [], advisor: true });
  expect(same.requests[0].tools.some((t: any) => t.name === "advisor")).toBe(false);
  const sen = fake([[msg("claude-opus-5-5", [{ type: "text", text: "x" }])]]);
  const r = await tiers(sen.anthropic, "senior", { advisor: true }).run;
  expect(sen.requests[0].tools.some((t: any) => t.name === "advisor")).toBe(false);
  expect(r.seniorRan).toBe(true);
});

test("an advisor consult is paid at the advisor's price, the executor's turns at its own, and the consult is counted and journaled", async () => {
  const consulted = {
    model: "claude-sonnet-5-5", stop_reason: "end_turn",
    content: [{ type: "server_tool_use", id: "s1", name: "advisor", input: {} }, { type: "advisor_tool_result", tool_use_id: "s1", content: { type: "advisor_redacted_result", encrypted_content: "x", stop_reason: "end_turn" } }, { type: "text", text: "held" }],
    usage: { input_tokens: 900, output_tokens: 120, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, iterations: [
      { type: "message", model: "claude-sonnet-5-5", input_tokens: 400, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      { type: "advisor_message", model: "claude-opus-5-5", input_tokens: 3000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      { type: "message", model: "claude-sonnet-5-5", input_tokens: 500, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    ] },
  };
  const f = fake([[consulted]]);
  const paid: [string, number, string | undefined][] = [], lines: string[] = [];
  const r = await runTier(f.anthropic, { tier: "manager", cfg: { ...DEFAULT_CONFIG, deciderModel: "claude-opus-5-5", managerModel: "claude-sonnet-5-5" }, system: "S", header: "H\n", pay: (m, u, k) => (paid.push([m, u.input_tokens, k]), 0), journal: (l) => void lines.push(l), state: {} as any, tools: () => [], advisor: true });
  expect(paid).toEqual([["claude-sonnet-5-5", 400, undefined], ["claude-opus-5-5", 3000, "advisor"], ["claude-sonnet-5-5", 500, undefined]]);
  expect(r.advice).toBe(1);
  expect(r.seniorRan).toBeFalsy();
  expect(lines).toEqual(["MANAGER consulted the senior as advisor"]);
});

test("a handoff after the manager marks the senior as having run", async () => {
  const f = fake([[msg("claude-sonnet-5-5", [call("escalate_to_senior", { reason: "flip" })], "tool_use")], [msg("claude-opus-5-5", [{ type: "text", text: "ok" }])]]);
  const r = await tiers(f.anthropic, "manager", { advisor: true }).run;
  expect(r.seniorRan).toBe(true);
  expect(f.requests[1].tools.some((t: any) => t.name === "advisor")).toBe(false);
});
