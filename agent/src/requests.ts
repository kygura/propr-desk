import type Anthropic from "@anthropic-ai/sdk";
import { DECIDER_MAX_TURNS, MANAGER_MAX_TURNS } from "./constants.js";
import { NEWS_SYSTEM, SCREENER_SYSTEM, REVIEW_SYSTEM, CANCEL_REVIEW_SYSTEM, TRIAGE_SYSTEM } from "./prompt.js";

export const SCREENER_MODEL = "claude-haiku-5-5" as const;
export const NEWS_MODEL = "claude-haiku-5-5" as const;
export { DECIDER_MAX_TURNS, MANAGER_MAX_TURNS };
export const DECIDER_MAX_TOKENS = 8000;

const stamp = (t: number) => new Date(t).toISOString().slice(0, 16).replace("T", " ");

/** One cheap call: no tools, thinking off (accepted on Haiku 5.5 at effort high or below), low effort, a few tokens out. */
export function screenerParams(snapshot: string): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model: SCREENER_MODEL, max_tokens: 200, thinking: { type: "disabled" }, output_config: { effort: "low" },
    system: SCREENER_SYSTEM, messages: [{ role: "user", content: snapshot }],
  };
}

/** The refusal reviewer: one call on the configured manager model, no tools, a small output cap (a JSON verdict). */
export function reviewParams(model: string, input: string): Anthropic.MessageCreateParamsNonStreaming {
  return { model, max_tokens: 2000, output_config: { effort: "low" }, system: REVIEW_SYSTEM, messages: [{ role: "user", content: input }] };
}

/** The cancel reviewer: the same one cheap call as the refusal reviewer, with the system prompt for a request to cancel a resting entry. */
export function cancelReviewParams(model: string, input: string): Anthropic.MessageCreateParamsNonStreaming {
  return { model, max_tokens: 2000, output_config: { effort: "low" }, system: CANCEL_REVIEW_SYSTEM, messages: [{ role: "user", content: input }] };
}

/**
 * The wire triage agent: one call on the manager model (not the Haiku of the screener and digest), low effort, no tools. It reads the new headlines and picks the ones
 * that must wake the senior now; it filters nothing out of the senior's view (every headline still reaches the senior's next run).
 */
export function triageParams(model: string, input: { list: string; book: string; thesis: string; recentWoke: string[]; now: number }): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model, max_tokens: 2000, output_config: { effort: "low" }, system: TRIAGE_SYSTEM,
    messages: [{ role: "user", content: `Now: ${stamp(input.now)} UTC.\n\nBook: ${input.book}\n\nThesis (excerpt): ${input.thesis}\n\n` +
      `Stories that already woke the senior lately (do not flag again):\n${input.recentWoke.length ? input.recentWoke.join("\n") : "none"}\n\nNew headlines:\n${input.list}` }],
  };
}

/** The news digest: Haiku with web search (Haiku 5.5 has no dynamic filtering, so the 20250305 tool), two searches at most. */
export function newsParams(now: number, previous?: { at: number; text: string } | null, wire?: string): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model: NEWS_MODEL, max_tokens: 1500, thinking: { type: "disabled" }, output_config: { effort: "low" },
    system: NEWS_SYSTEM,
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }],
    messages: [{ role: "user", content: `Now: ${stamp(now)} UTC. Give the digest.${previous ? `\n\nPrevious digest (${stamp(previous.at)} UTC):\n${previous.text}` : ""}${wire ? `\n\nWire headlines (RSS, newest first, last 6h):\n${wire}` : ""}` }],
  };
}

export const ADVISOR_BETA = "advisor-tool-2026-03-01";
export const ADVISOR_MAX_TOKENS = 1200; // advice is a few sentences of judgment, not a plan written out
/**
 * The advisor tool for the manager's runs: the senior model, consulted once per run (server-side, mid-turn) instead of a full handoff. Its prompt is not
 * cached: with one consult per run a cache write would cost 1.25x and seldom be read. The advice comes back encrypted (advisor_redacted_result): the
 * runner sends it back as it is, nothing here reads it.
 */
export const advisorTool = (model: string) => ({ type: "advisor_20260301" as const, name: "advisor" as const, model, max_uses: 1, max_tokens: ADVISOR_MAX_TOKENS });

/**
 * The decider's tool-runner request. Cache layout, stable to volatile: tools, then the system prompt (a 1 hour marker on its last block, so tools + system
 * are one cache entry shared by every escalation while the config is unchanged), then the messages, which carry everything that changes per tick
 * and get the top-level marker (caching the growing conversation across the loop's turns). Full history is sent each turn (`thread: false`).
 */
export function deciderParams<T>(o: { model: string; effort: "low" | "medium" | "high"; system: string; user: string; tools: T[]; maxTurns?: number; advisor?: string }) {
  return {
    model: o.model,
    max_tokens: DECIDER_MAX_TOKENS,
    max_iterations: o.maxTurns ?? DECIDER_MAX_TURNS,
    thread: false as const,
    output_config: { effort: o.effort },
    betas: ["server-side-fallback-2026-07-01", ...(o.advisor ? [ADVISOR_BETA] : [])],
    fallbacks: "default" as const,
    cache_control: { type: "ephemeral" as const },
    // tools + system (the playbook included) are the static prefix: a 1 hour breakpoint, so ticks 15+ minutes apart read it (0.1x) instead of rewriting it (1.25x) each time; the 1 hour entry must come BEFORE the 5 minute one
    system: [{ type: "text" as const, text: o.system, cache_control: { type: "ephemeral" as const, ttl: "1h" as const } }],
    tools: o.advisor ? [...o.tools, advisorTool(o.advisor)] : o.tools,
    messages: [{ role: "user" as const, content: o.user }],
  };
}
