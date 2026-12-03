import { expect, test } from "bun:test";
import { z } from "zod";
import { RR_FACTOR } from "./confidence";
import { EXTREME_PCT, SWING_BARS } from "../../backend/src/guards";
import { STOP_LIQ_SHARE } from "../../backend/src/limits";
import { DEFAULT_CONFIG } from "../../backend/src/schema";
import { DECIDER_MAX_TURNS } from "./constants";
import { BLACKOUT_AFTER_MIN, BLACKOUT_BEFORE_MIN, PRE_MIN } from "./events";
import type { DeskClient } from "../../client/src/index";
import { callCost } from "./budget";
import { marketsText, settingsText, systemPrompt, SYSTEM, NEWS_SYSTEM, CANCEL_REVIEW_SYSTEM, REVIEW_SYSTEM } from "./prompt";
import { cancelReviewParams, deciderParams, newsParams, reviewParams, screenerParams } from "./requests";
import { estTokens } from "./screen";
import { makeTools } from "./tools";

const MIN_CACHEABLE = 512; // Opus 5.5 / Sonnet 5.5 / Haiku 5.5 (shared/prompt-caching.md)
const playbook = "## Thesis\nBias long above 6950\n".repeat(20);
const tools = () => makeTools({ client: {} as DeskClient, dry: () => false, paused: () => false, journal: () => {}, thesisFile: "/dev/null" })
  .map((t) => ({ name: t.name, description: t.description, input_schema: z.toJSONSchema(t.inputSchema) }));
const params = (o: { user?: string; system?: string; model?: string; tools?: ReturnType<typeof tools> } = {}) =>
  deciderParams({ model: o.model ?? "claude-opus-5-5", effort: "medium", system: o.system ?? systemPrompt(playbook), user: o.user ?? "snapshot 1", tools: o.tools ?? tools() });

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
  expect(p.system.at(-1)!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" }); // the static prefix lives an hour, so ticks 15 minutes apart read it
  expect(p.cache_control).toEqual({ type: "ephemeral" }); // the growing conversation: the short one comes after the long one
  expect(estTokens(JSON.stringify(p.tools) + p.system[0]!.text)).toBeGreaterThan(MIN_CACHEABLE * 2);
  expect(p.messages).toHaveLength(1);
  expect(p.system[0]!.text).not.toContain("UNIQUE-PER-TICK-TEXT"); // nothing per-tick in the prefix
  expect(p.messages[0]!.content).toBe("UNIQUE-PER-TICK-TEXT");
  expect(p.max_iterations).toBe(DECIDER_MAX_TURNS);
  expect(p.thread).toBe(false);
});

test("the system prompt has no placeholders left and does not change between calls", () => {
  const a = systemPrompt(playbook);
  expect(a).not.toMatch(/\{(bar|staleH|distPct|target|playbook)\}/);
  expect(a).toBe(systemPrompt(playbook));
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

test("a settings change does NOT touch the cached prefix (settings live in the user header); a different model or tool set does", () => {
  const api = fakeApi();
  api(params());
  const header = (c: object) => settingsText({ ...DEFAULT_CONFIG, ...c });
  expect(header({ minRR: 3 })).not.toBe(header({}));
  expect(api(params({ user: header({ minRR: 3 }) })).cache_read_input_tokens).toBeGreaterThan(0); // same system, same tools: still a hit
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

test("the prompt names all five markets with their caps; leverage is the agent's choice, not a target", () => {
  const p = systemPrompt(playbook);
  for (const m of ["SP500", "NASDAQ", "GOLD", "WTI", "BRENT", "xyz:BRENTOIL", "$770,000", "$680,000"]) expect(p).toContain(m);
  expect(p).toContain("every open_bracket must state its leverage");
  expect(p).toContain("fixed once a position is open");
  expect(p).not.toContain("below that asset's target");
  expect(settingsText(DEFAULT_CONFIG)).not.toContain("Target leverage");
  expect(marketsText()).toContain("BRENT (xyz:BRENTOIL, max 10x");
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

test("wire headlines go into the news request when there are any, and are absent when empty", () => {
  const now = Date.UTC(2026, 11, 2, 15, 0);
  const wire = "14:50Z search.cnbc.com - Cloudflare CEO warns RSA is at risk";
  const withWire = newsParams(now, null, wire).messages[0]!.content as string;
  expect(withWire).toContain(`Wire headlines (RSS, newest first, last 6h):\n${wire}`);
  expect(newsParams(now, null, "").messages[0]!.content as string).not.toContain("Wire headlines");
  expect(newsParams(now, null).messages[0]!.content as string).not.toContain("Wire headlines");
  expect(NEWS_SYSTEM).toContain("systemic tech and security shocks");
  expect(NEWS_SYSTEM).toContain("wire headlines from RSS feeds");
});

test("the news prompt asks for NARRATIVE lines per group and for the markets affected, not always indices", () => {
  expect(NEWS_SYSTEM).toContain("NARRATIVE: <group> - <dominant theme> - <strengthening|steady|fading|flipped vs previous>");
  expect(NEWS_SYSTEM).toContain("<INDICES|GOLD|OIL> | <time or source> - <headline> - <direction>");
  expect(NEWS_SYSTEM).not.toContain("likely effect on indices");
});

test("the decider must say whether the narrative supports the thesis and re-evaluate entries on a contradiction", () => {
  const p = systemPrompt(playbook);
  expect(p).toContain("narrative supports|contradicts the thesis");
  expect(p).toMatch(/contradicting narrative.*re-evaluating the working entries/s);
});

test("the settings header carries every threshold the guards enforce, from the config", () => {
  const h = settingsText({ ...DEFAULT_CONFIG, minEntryOffsetPct: 0.2, levelTolerancePct: 0.3, minStopAtr: 0.7, minRR: 2.5, maxNewEntriesPerDay: 2, reentryCooldownMin: 90, staleSetupHours: 8, maxEntryDistancePct: 0.4, aggressiveness: "low" });
  for (const t of ["at least 0.2% from the mid", "within 0.3% of their level", "at least 0.7 x the 4h ATR", "reward:risk at least 2.5", "at most 2 new entries", "90 min without a re-entry", "older than 8h", "farther than 0.4%", "Be very selective"]) expect(h).toContain(t);
});

test("the cached prefix quotes the code's constants, so the text cannot drift from the guards", () => {
  const p = systemPrompt(playbook);
  expect(p).toContain(`within ${EXTREME_PCT}% of the last hour's extreme`);
  expect(p).toContain(`last ${SWING_BARS["4h"]} closed 4h`);
  expect(p).toContain(`${SWING_BARS["1d"]} daily candles`);
  expect(p).toContain(`from ${BLACKOUT_BEFORE_MIN} minutes before to ${BLACKOUT_AFTER_MIN} minutes after`);
  expect(p).toContain(`at most ${DECIDER_MAX_TURNS} model turns`);
  expect(p).toContain(`event T-${PRE_MIN}`);
  expect(p).toContain(`${STOP_LIQ_SHARE * 100}% of that distance`);
});

test("the prompt explains the confidence score in a few lines and the old counter-thesis half-size rule is gone", () => {
  const p = systemPrompt(playbook);
  expect(p).toContain('takes a "confidence" object');
  for (const f of ["level", "catalyst", "htf", "narrative", "rr"]) expect(p).toContain(f);
  expect(p).toContain(`reward:risk of at least ${RR_FACTOR}`);
  expect(p).toContain("QUOTE at least 25 characters of a current NARRATIVE line of the asset's group");
  expect(p).not.toContain("aligned");
  expect(p).not.toContain("capped at half");
  expect(p.split("\n").filter((l) => /confidence/i.test(l)).length).toBeLessThanOrEqual(4);
});

test("the prompt puts the index book first and gives gold and oil their own desks and thesis sections", () => {
  const p = systemPrompt(playbook);
  expect(p).toContain("Book priority: NASDAQ 100 (xyz:XYZ100) and S&P 500 (xyz:SP500) are the primary book");
  expect(p).toContain("do not lower leverage on an index entry unless the buffer forces it");
  expect(p).toContain("Code adds +1 rung to every index entry");
  expect(p).toContain("Gold desk (xyz:GOLD): the drivers are real yields, the US dollar, the Fed path, safe-haven flows and central bank buying");
  expect(p).toContain("Oil desk (xyz:CL, xyz:BRENTOIL): the drivers, in order, are geopolitics");
  expect(p).toContain("check the news digest's OIL lines before any oil entry");
  expect(p).toContain('THESIS.md keeps three sections, "## Indices", "## Gold" and "## Oil", and each update keeps all three');
});

test("the risk ladder text has no loss step and names the index step", () => {
  const h = settingsText({ ...DEFAULT_CONFIG, riskLadder: [{ min: 1, max: 2 }, { min: 2, max: 3 }] });
  expect(h).toContain("+1 for index entries (NASDAQ 100, S&P 500)");
  expect(h).not.toContain("two losses");
});

test("the news prompt groups headlines by INDICES, GOLD and OIL and names the oil drivers", () => {
  expect(NEWS_SYSTEM).toContain("list the headlines of each group together, in the order INDICES, GOLD, OIL");
  expect(NEWS_SYSTEM).toContain("mainly geopolitics (Middle East, Hormuz, Russia, sanctions), supply shocks and macro shocks, then OPEC+ decisions and EIA/API inventory reports");
});

test("the confidence thresholds are in the settings header, not the cached prefix", () => {
  const h = settingsText({ ...DEFAULT_CONFIG, minConfidence: 4, catalystHorizonH: 12, confidenceSize: { 3: 50, 4: 70, 5: 90 } });
  expect(h).toContain("at least 4/5 to enter; size at 3/4/5 = 50% / 70% / 90% of the margin-allowed size");
  expect(h).toContain("within 12h");
  expect(systemPrompt(playbook)).not.toContain("50% / 70% / 90%");
});

test("the static prefix is byte-identical across ticks with different prices; only the user message changes; each model has its own prefix", () => {
  const a = params({ user: "SP500 7424.9 WTI 61.2 12:00Z uPnL 0" }), b = params({ user: "SP500 7391.1 WTI 62.8 12:15Z uPnL -41" });
  expect(JSON.stringify([a.tools, a.system])).toBe(JSON.stringify([b.tools, b.system]));
  expect(a.messages).not.toEqual(b.messages);
  const sonnet = params({ model: "claude-sonnet-5-5", user: "x" });
  expect(JSON.stringify([sonnet.tools, sonnet.system])).toBe(JSON.stringify([a.tools, a.system])); // the same bytes, but the API keys the entry by model: see fakeApi
  const api = fakeApi();
  api(a);
  expect(api(b).cache_read_input_tokens).toBeGreaterThan(0); // the second tick reads the first tick's prefix
  expect(api(sonnet).cache_read_input_tokens).toBe(0); // and Sonnet writes its own
  expect(api(params({ model: "claude-sonnet-5-5", user: "y" })).cache_read_input_tokens).toBeGreaterThan(0);
});

test("1 hour cache writes are priced at 2x input, 5 minute ones at 1.25x; the 1h prefix is cheaper than a 5m one rewritten every tick of a 15 minute cadence", () => {
  const mk = (w1h: number, w5: number) => ({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: w1h + w5, cache_read_input_tokens: 0, cache_creation: { ephemeral_1h_input_tokens: w1h, ephemeral_5m_input_tokens: w5 } });
  expect(callCost("claude-opus-5-5", mk(1e6, 0))).toBeCloseTo(8); // 2 x 4
  expect(callCost("claude-opus-5-5", mk(0, 1e6))).toBeCloseTo(5);
  expect(callCost("claude-sonnet-5-5", mk(1e6, 1e6))).toBeCloseTo(4 + 2.5);
  const prefix = estTokens(JSON.stringify(tools()) + systemPrompt(playbook));
  const before = 4 * (callCost("claude-opus-5-5", mk(0, prefix)) / 4); // every tick rewrites the prefix at 5m prices (the 5 minute entry expired between ticks)
  const hourly = callCost("claude-opus-5-5", mk(prefix, 0)), read = (prefix * 0.2) / 1e6;
  const after = (hourly + 3 * read) / 4; // four 15 minute ticks an hour: one write, three reads
  expect(after).toBeLessThan(before / 2);
});

test("the cancel reviewer is one tool-free call on the given model with its own system prompt", () => {
  const p = cancelReviewParams("claude-sonnet-5-5", "order: SP500 long 6990");
  expect(p).toEqual({ model: "claude-sonnet-5-5", max_tokens: 2000, output_config: { effort: "low" }, system: CANCEL_REVIEW_SYSTEM, messages: [{ role: "user", content: "order: SP500 long 6990" }] });
  expect("tools" in p).toBe(false);
  expect(p.system).not.toBe(reviewParams("claude-sonnet-5-5", "x").system);
  expect(reviewParams("claude-sonnet-5-5", "x").system).toBe(REVIEW_SYSTEM);
  expect(CANCEL_REVIEW_SYSTEM).toContain('{"verdict": "valid" | "invalid", "objection": "<=300 chars"}');
});
