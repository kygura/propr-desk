import type Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { State } from "../../client/src/index.js";
import { PRICES, type PricedModel, type Usage } from "./budget.js";
import { DECIDER_MAX_TURNS, deciderParams, MANAGER_MAX_TURNS } from "./requests.js";

/** The model that priced a response: what the API says it ran (a fallback may differ), else the one we asked for. */
export const priced = (ran: string | undefined, asked: PricedModel): PricedModel => (Object.keys(PRICES) as PricedModel[]).find((m) => ran?.startsWith(m)) ?? asked;

export const ESCALATE_TOOL = () => betaZodTool({
  name: "escalate_to_senior",
  description: "Hand this situation to the senior model (new position, flip, large risk change, or you are unsure). Ends your run: give the reason it needs to know.",
  inputSchema: z.object({ reason: z.string().min(1).max(400) }),
  run: async () => "handed off",
});

/** What the manager may do: look, manage what exists (tighter stops, cancel, reduce, close, breakeven) and journal. Opening positions and rewriting the thesis are the senior's. */
export const MANAGER_TOOLS = new Set(["get_state", "get_candles", "move_stop", "cancel_order", "reduce_position", "close_position", "set_breakeven", "tune_wakes", "write_journal"]);
export const MANAGER_NOTE = `You are the first-line manager (a cheaper model, at most ${MANAGER_MAX_TURNS} turns). You can look, tighten stops, cancel orders, reduce or close, arm a breakeven, tune the wake settings and journal; you cannot open positions or edit the thesis. For a new position, a flip, a large change of risk, or when you are unsure, call escalate_to_senior with the reason and stop.\n`;
/** The manager's note when the senior model sits beside it as an advisor: unsure means ask the advisor first; a handoff is for what only the senior can do. */
export const MANAGER_ADVISOR_NOTE = `You are the first-line manager (a cheaper model, at most ${MANAGER_MAX_TURNS} turns). You can look, tighten stops, cancel orders, reduce or close, arm a breakeven, tune the wake settings and journal; you cannot open positions or edit the thesis.
The advisor tool is the senior strategist, and you may consult it once in this run. When the right call is not obvious (a stop or level about to be hit, news that may change the bias, whether to cut or hold), call advisor before you act, then act on its advice yourself.
Call escalate_to_senior only for what you cannot do: a new position, a flip, or a thesis change (also when the advisor says one is needed). Give the reason and stop.\n`;
/** The manager runs with the senior as advisor unless MANAGER_ADVISOR=0 (or both tiers are the same model). */
export const advisorOn = (env = process.env.MANAGER_ADVISOR) => env !== "0" && env !== "false";

export interface RunStats { iterations: number; input: number; cacheWrite: number; cached: number; output: number; searches: number; thesisUpdates: number; final?: Anthropic.Beta.BetaMessage; handoff?: string;
  /** Advisor consultations in the run. */ advice?: number;
  /** The senior model ran (directly or after a handoff): it has read the header, the wire block included. */ seniorRan?: boolean }
/** Two runs of one tick as one: the counts add up and the later run's last message stands. */
export const addStats = (a: RunStats, b: RunStats): RunStats => ({
  iterations: a.iterations + b.iterations, input: a.input + b.input, cacheWrite: a.cacheWrite + b.cacheWrite, cached: a.cached + b.cached,
  output: a.output + b.output, searches: a.searches + b.searches, thesisUpdates: a.thesisUpdates + b.thesisUpdates, final: b.final,
  advice: (a.advice ?? 0) + (b.advice ?? 0), seniorRan: !!(a.seniorRan || b.seniorRan),
});
export type Pay = (model: PricedModel, usage: Usage, kind?: string) => number;

type IterUsage = Usage & { type: string; model?: string | null };
/**
 * Pays one response. With an advisor consult in it, usage.iterations splits the turn into the executor's sampling (`message`, `fallback_message`) and the advisor's
 * (`advisor_message`): each is paid at its own model's price, so an Opus consult is never billed at the Sonnet rate. Without one, the top-level usage is paid as before.
 */
export function payResponse(pay: Pay, ran: string | undefined, asked: PricedModel, usage: Usage & { iterations?: IterUsage[] | null }, advisor?: PricedModel): void {
  const it = usage.iterations ?? [];
  if (!it.some((x) => x.type === "advisor_message")) { pay(priced(ran, asked), usage); return; }
  for (const x of it) {
    if (x.type === "advisor_message") pay(priced(x.model ?? undefined, advisor ?? asked), x, "advisor");
    else if (x.type === "message" || x.type === "fallback_message") pay(priced(x.model ?? ran, asked), { ...x, server_tool_use: null });
  }
  const searches = usage.server_tool_use?.web_search_requests ?? 0; // per-request fees are on the top level only
  if (searches) pay(priced(ran, asked), { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: searches } });
}

/** One model run over the tool loop, paid turn by turn. With `handoff`, a call of escalate_to_senior ends the run (its reason is returned). With `advisor`, the run may consult that model once. */
export async function runModel(anthropic: Anthropic, o: { model: PricedModel; effort: "low" | "medium" | "high"; maxTurns: number; system: string; user: string; tools: any[]; pay: Pay; handoff?: boolean; advisor?: PricedModel }): Promise<RunStats> {
  const st: RunStats = { iterations: 0, input: 0, cacheWrite: 0, cached: 0, output: 0, searches: 0, thesisUpdates: 0, advice: 0 };
  const runner = anthropic.beta.messages.toolRunner(deciderParams({ model: o.model, effort: o.effort, system: o.system, user: o.user, tools: o.tools, maxTurns: o.maxTurns, advisor: o.advisor }));
  for await (const message of runner) {
    st.iterations++;
    st.input += message.usage.input_tokens;
    st.cacheWrite += message.usage.cache_creation_input_tokens ?? 0;
    st.cached += message.usage.cache_read_input_tokens ?? 0;
    st.output += message.usage.output_tokens;
    payResponse(o.pay, message.model, o.model, message.usage as Parameters<typeof payResponse>[3], o.advisor); // paid as each turn lands, so a later error cannot lose the spend
    st.final = message;
    for (const b of message.content) {
      if (b.type === "server_tool_use" && b.name === "web_search") st.searches++;
      if (b.type === "server_tool_use" && (b.name as string) === "advisor") st.advice = (st.advice ?? 0) + 1;
      if (b.type === "tool_use" && b.name === "update_thesis") st.thesisUpdates++;
      if (o.handoff && b.type === "tool_use" && b.name === "escalate_to_senior") st.handoff = String((b.input as { reason?: string }).reason ?? "unsure");
    }
    if (st.handoff) break; // the senior takes over: the manager's other tool calls in this turn are not run
  }
  return st;
}

export interface TierIn {
  tier: "senior" | "manager";
  cfg: { managerModel: PricedModel; deciderModel: PricedModel; deciderEffort: "low" | "medium" | "high" };
  system: string; header: string; pay: Pay; journal: (line: string) => void; state: State;
  /** The base tools; `seed` is a desk state the first get_state may reuse (only while nothing has acted yet). */
  tools: (seed?: State) => any[];
  seniorExtra?: any[];
  /** Asked before the senior takes over a manager's case: false (the budget has tightened meanwhile) keeps it with the manager. */
  canHandOff?: () => boolean;
  /** Give the manager the senior as advisor (default: advisorOn(), from MANAGER_ADVISOR). */
  advisor?: boolean;
}

/** HARD escalations go straight to the senior (decider model). SOFT ones start with the manager, which may hand over; the senior then gets its reason. */
export async function runTier(anthropic: Anthropic, i: TierIn): Promise<RunStats> {
  const senior = async (user: string, seed?: State) => ({ ...(await runModel(anthropic, {
    model: i.cfg.deciderModel, effort: i.cfg.deciderEffort, maxTurns: DECIDER_MAX_TURNS, system: i.system, user, pay: i.pay, tools: [...i.tools(seed), ...(i.seniorExtra ?? [])],
  })), seniorRan: true });
  if (i.tier === "senior") return senior(`${i.header}Decide now.`, i.state);
  const advisor = (i.advisor ?? advisorOn()) && i.cfg.deciderModel !== i.cfg.managerModel ? i.cfg.deciderModel : undefined;
  const m = await runModel(anthropic, {
    model: i.cfg.managerModel, effort: "medium", maxTurns: MANAGER_MAX_TURNS, system: i.system, user: `${i.header}${advisor ? MANAGER_ADVISOR_NOTE : MANAGER_NOTE}Decide now.`,
    tools: [...i.tools(i.state).filter((t) => MANAGER_TOOLS.has(t.name)), ESCALATE_TOOL()], pay: i.pay, handoff: true, advisor,
  });
  if (m.advice) i.journal(`MANAGER consulted the senior as advisor`);
  if (!m.handoff) return m;
  if (i.canHandOff && !i.canHandOff()) { i.journal(`MANAGER wanted to escalate (${m.handoff}) but the budget no longer allows it`); return { ...m, handoff: undefined }; }
  i.journal(`MANAGER escalated to senior: ${m.handoff}`);
  const s = await senior(`${i.header}The manager handed this to you: ${m.handoff}\nIt may already have acted: call get_state first.\nDecide now.`);
  return addStats(m, s);
}
