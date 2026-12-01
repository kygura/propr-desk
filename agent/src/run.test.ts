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
const tiers = (anthropic: Anthropic, tier: "senior" | "manager", extra: object = {}) => {
  const paid: [string, number][] = [], lines: string[] = [];
  const pay: Pay = (model, u) => (paid.push([model, u.input_tokens]), 0);
  const run = runTier(anthropic, {
    tier, cfg: { ...DEFAULT_CONFIG, deciderModel: "claude-opus-5-5", managerModel: "claude-sonnet-5-5" }, system: "SYS", header: "HEADER\n", pay, journal: (l) => void lines.push(l),
    state: {} as any, tools: (seed) => [{ name: "base", seeded: !!seed }], seniorExtra: [{ name: "web_search" }], ...extra,
  });
  return { run, paid, lines };
};

test("a HARD escalation goes straight to the senior model, with its effort, 4 turns and no escalate tool", async () => {
  const f = fake([[msg("claude-opus-5-5", [{ type: "text", text: "done" }])]]);
  const t = tiers(f.anthropic, "senior");
  const r = await t.run;
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]).toMatchObject({ model: "claude-opus-5-5", max_iterations: 4, output_config: { effort: "medium" } });
  expect(f.requests[0].tools.map((x: any) => x.name)).toEqual(["base", "web_search"]);
  expect(f.requests[0].messages[0].content).toBe("HEADER\nDecide now.");
  expect(r.final?.stop_reason).toBe("end_turn");
  expect(t.paid).toEqual([["claude-opus-5-5", 100]]);
});

test("a SOFT escalation runs the manager (Sonnet, medium, 3 turns, with escalate_to_senior and the manager note)", async () => {
  const f = fake([[msg("claude-sonnet-5-5", [{ type: "text", text: "held" }])]]);
  const r = await tiers(f.anthropic, "manager").run;
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]).toMatchObject({ model: "claude-sonnet-5-5", max_iterations: 3, output_config: { effort: "medium" } });
  expect(f.requests[0].tools.map((x: any) => x.name)).toEqual(["base", "escalate_to_senior"]); // no live web for the manager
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
  expect(f.requests[1].tools.map((x: any) => x.name)).toEqual(["base", "web_search"]); // the senior has no escalate tool
  expect(f.requests[1].tools[0].seeded).toBe(false); // the seed state may be stale after the manager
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
