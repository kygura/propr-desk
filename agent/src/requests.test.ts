import { expect, test } from "bun:test";
import { z } from "zod";
import { DEFAULT_CONFIG } from "../../backend/src/schema";
import type { DeskClient } from "../../client/src/index";
import { callCost } from "./budget";
import { marketsText, systemPrompt, SYSTEM, targetsText, NEWS_SYSTEM } from "./prompt";
import { deciderParams, DECIDER_MAX_TURNS, newsParams, screenerParams } from "./requests";
import { estTokens } from "./screen";
import { makeTools } from "./tools";

const MIN_CACHEABLE = 512; // Opus 5.5 / Sonnet 5.5 / Haiku 5.5 (shared/prompt-caching.md)
const playbook = "## Thesis\nBias long above 6950\n".repeat(20);
const tools = () => makeTools({ client: {} as DeskClient, dry: () => false, paused: () => false, journal: () => {}, thesisFile: "/dev/null" })
  .map((t) => ({ name: t.name, description: t.description, input_schema: z.toJSONSchema(t.inputSchema) }));
const params = (o: { user?: string; system?: string; model?: string; tools?: ReturnType<typeof tools> } = {}) =>
  deciderParams({ model: o.model ?? "claude-opus-5-5", effort: "medium", system: o.system ?? systemPrompt(DEFAULT_CONFIG, playbook), user: o.user ?? "snapshot 1", tools: o.tools ?? tools() });

/** A stand-in for the API's prefix cache: tools + system up to the marker are one entry; nothing else is read. Models do not share entries. */
function fakeApi() {
  const seen = new Set<string>();
  return (p: ReturnType<typeof params>) => {
    const prefix = JSON.stringify([p.model, p.tools, p.system.map((b) => b.text)]);
    const tokens = estTokens(prefix);
    const hit = seen.has(prefix);
    if (!p.system.at(-1)?.cache_control || tokens < MIN_CACHEABLE) return { input_tokens: tokens + 800, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    seen.add(prefix);
    return { input_tokens: 800, output_tokens: 500, cache_creation_input_tokens: hit ? 0 : tokens, cache_read_input_tokens: hit ? tokens : 0 };
  };
}

test("the stable prefix (tools + system) carries the cache marker and is above the model's cache minimum", () => {
  const p = params({ user: "UNIQUE-PER-TICK-TEXT" });
  expect(p.system.at(-1)!.cache_control).toEqual({ type: "ephemeral" });
  expect(p.cache_control).toEqual({ type: "ephemeral" }); // the growing conversation
  expect(estTokens(JSON.stringify(p.tools) + p.system[0]!.text)).toBeGreaterThan(MIN_CACHEABLE * 2);
  expect(p.messages).toHaveLength(1);
  expect(p.system[0]!.text).not.toContain("UNIQUE-PER-TICK-TEXT"); // nothing per-tick in the prefix
  expect(p.messages[0]!.content).toBe("UNIQUE-PER-TICK-TEXT");
  expect(p.max_iterations).toBe(DECIDER_MAX_TURNS);
  expect(p.thread).toBe(false);
});

test("the system prompt has no placeholders left and does not change between calls", () => {
  const a = systemPrompt(DEFAULT_CONFIG, playbook);
  expect(a).not.toMatch(/\{(bar|staleH|distPct|target|playbook)\}/);
  expect(a).toBe(systemPrompt(DEFAULT_CONFIG, playbook));
  expect(SYSTEM).not.toMatch(/\d{4}-\d{2}-\d{2}/); // no dates in the cached prefix
});

test("the second escalation reads the prefix from cache (cache_read > 0) and costs less", () => {
  const api = fakeApi();
  const first = api(params({ user: "snapshot 1" }));
  const second = api(params({ user: "a completely different snapshot 2" }));
  expect(first.cache_read_input_tokens).toBe(0);
  expect(first.cache_creation_input_tokens).toBeGreaterThan(0);
  expect(second.cache_read_input_tokens).toBeGreaterThan(0);
  expect(second.cache_creation_input_tokens).toBe(0);
  expect(callCost("claude-opus-5-5", second)).toBeLessThan(callCost("claude-opus-5-5", first));
});

test("anything that changes the prefix misses the cache: a config change, a different model, a different tool set", () => {
  const api = fakeApi();
  api(params());
  expect(api(params({ system: systemPrompt({ ...DEFAULT_CONFIG, targetLeverage: 20 }, playbook) })).cache_read_input_tokens).toBe(0);
  expect(api(params({ model: "claude-sonnet-5-5" })).cache_read_input_tokens).toBe(0);
  expect(api(params({ tools: tools().slice(1) })).cache_read_input_tokens).toBe(0);
  expect(api(params()).cache_read_input_tokens).toBeGreaterThan(0); // the original is still cached
});

test("without the marker nothing is cached at all", () => {
  const p = params();
  const bare = { ...p, system: [{ type: "text" as const, text: p.system[0]!.text }] } as unknown as ReturnType<typeof params>;
  const api = fakeApi();
  api(bare);
  expect(api(bare).cache_read_input_tokens).toBe(0);
});

test("the screener is one tool-less, thinking-off, low-effort Haiku call with a small output cap", () => {
  const p = screenerParams("snapshot");
  expect(p).toMatchObject({ model: "claude-haiku-5-5", thinking: { type: "disabled" }, output_config: { effort: "low" } });
  expect(p.tools).toBeUndefined();
  expect(p.max_tokens).toBeLessThanOrEqual(300);
});

test("the news digest uses Haiku with the web search version it supports and at most 2 searches", () => {
  const p = newsParams(Date.UTC(2026, 11, 2, 12));
  expect(p.model).toBe("claude-haiku-5-5");
  expect(p.tools).toEqual([{ type: "web_search_20250305", name: "web_search", max_uses: 2 }]);
  expect(p.system).toContain("AT MOST 8");
});

test("the prompt names all five markets with their caps, and the per-market leverage targets", () => {
  const p = systemPrompt(DEFAULT_CONFIG, playbook);
  for (const m of ["SP500", "NASDAQ", "GOLD", "WTI", "BRENT", "xyz:BRENTOIL", "$770,000", "$680,000"]) expect(p).toContain(m);
  expect(targetsText(40)).toBe("SP500 40x, NASDAQ 40x, GOLD 20x, WTI 10x, BRENT 10x");
  expect(targetsText(15)).toBe("SP500 15x, NASDAQ 15x, GOLD 15x, WTI 10x, BRENT 10x");
  expect(marketsText()).toContain("BRENT (xyz:BRENTOIL, max 10x");
  expect(p).toContain(targetsText(DEFAULT_CONFIG.targetLeverage));
});

test("the news digest prompt covers gold and oil drivers", () => {
  for (const k of ["real yields", "US dollar", "OPEC+", "EIA/API", "geopolitics"]) expect(NEWS_SYSTEM).toContain(k);
});

test("the previous digest and its time go into the next news request; the first one has none", () => {
  const now = Date.UTC(2026, 11, 2, 15, 0), then = Date.UTC(2026, 11, 2, 12, 0);
  const first = newsParams(now, null).messages[0]!.content as string;
  expect(first).not.toContain("Previous digest");
  const next = newsParams(now, { at: then, text: "NARRATIVE: gold - safe-haven bid - steady" }).messages[0]!.content as string;
  expect(next).toContain("Previous digest (2026-12-02 12:00 UTC):\nNARRATIVE: gold - safe-haven bid - steady");
  expect(next).toContain("Now: 2026-12-02 15:00 UTC");
});

test("the news prompt asks for NARRATIVE lines per group and for the markets affected, not always indices", () => {
  expect(NEWS_SYSTEM).toContain("NARRATIVE: <group> - <dominant theme> - <strengthening|steady|fading|flipped vs previous>");
  expect(NEWS_SYSTEM).toContain("<markets affected: indices, gold and/or oil");
  expect(NEWS_SYSTEM).not.toContain("likely effect on indices");
});

test("the decider must say whether the narrative supports the thesis and re-evaluate entries on a contradiction", () => {
  const p = systemPrompt(DEFAULT_CONFIG, playbook);
  expect(p).toContain("narrative supports|contradicts the thesis");
  expect(p).toMatch(/contradicting narrative.*re-evaluating the working entries/s);
});
