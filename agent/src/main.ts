import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientFromEnv, type DeskClient, type Heartbeat } from "../../client/src/index.js";
import { TEXT_MAX } from "../../backend/src/limits.js";
import { callCost, createLedger, PRICES, type LedgerHandle, type PricedModel, type Usage } from "./budget.js";
import { INTERVALS, fetchCandles, isBigMove, newsDue, staleLine, staleSetups, summarizeAsset } from "./context.js";
import { BEAT_MS, createControl, type Control } from "./control.js";
import { systemPrompt } from "./prompt.js";
import { deciderParams, NEWS_MODEL, newsParams, DECIDER_MAX_TURNS, SCREENER_MODEL, screenerParams } from "./requests.js";
import { assembleDigest, narrativeFlips } from "./narrative.js";
import { buildSnapshot, forcedEscalation, parseScreen } from "./screen.js";
import { ASSET_IDS } from "../../backend/src/assets.js";
import { journalTo, makeTools } from "./tools.js";
import { fetchDesk, fetchMids, wakeReason, type Level, type Snap } from "./wake.js";

// THESIS.md and journal.md live here: set AGENT_STATE_DIR to a persistent volume on hosts with an ephemeral disk.
const STATE_DIR = process.env.AGENT_STATE_DIR ?? new URL("..", import.meta.url).pathname;
const JOURNAL = join(STATE_DIR, "journal.md");
const THESIS = join(STATE_DIR, "THESIS.md"); // gitignored, rewritten by update_thesis
const PLAYBOOK = new URL("../../PLAYBOOK.md", import.meta.url).pathname;
const CONFIG_FILE = join(STATE_DIR, "agent-config.json"); // last config received from the desk
const ONCE = process.argv.includes("--once");
const ENV_DRY = process.env.DRY_RUN === "1";
const STATE_MS = 120_000; // desk state (positions + working orders) is polled at most this often
const IDLE_MS = 5_000; // while waiting, config changes (pause, tick now) are noticed this fast
const END = new Date("2026-12-07T20:00:00Z"); // ponytail: hardcoded competition end, confirm the exact time on the site

let ctl!: Control; // set in main(), so importing this module has no side effects
let ledger!: LedgerHandle; // spend per UTC day, also set in main()
const journal = journalTo(JOURNAL, () => ctl.dry());
const tail = (n: number) => (existsSync(JOURNAL) ? readFileSync(JOURNAL, "utf8").split("\n").filter(Boolean).slice(-n).join("\n") : "");

/** THESIS.md is seeded once from the Thesis + Levels sections of the playbook. */
function loadThesis(playbook: string): string {
  if (!existsSync(THESIS)) writeFileSync(THESIS, (playbook.match(/## Thesis[\s\S]*?(?=\n## Live setups)/)?.[0] ?? "## Thesis\n(none yet)") + "\n");
  return readFileSync(THESIS, "utf8");
}

const CANDLE_HOURS = { "15m": 48, "1h": 96, "4h": 336 } as const;
const flaggedStale = new Map<string, number>(); // orderId -> when it was last flagged stale, so one order is not re-flagged every tick

/** The model that priced a response: what the API says it ran (a fallback may differ), else the one we asked for. */
const priced = (ran: string | undefined, asked: PricedModel): PricedModel => (Object.keys(PRICES) as PricedModel[]).find((m) => ran?.startsWith(m)) ?? asked;
const text = (m: { content: { type: string; text?: string }[] }) => m.content.flatMap((b) => (b.type === "text" ? [b.text ?? ""] : [])).join("\n").trim();

/** Refresh the news digest when it is due (Haiku + web search, <= 8 lines). A failure keeps the old digest. */
async function refreshNews(anthropic: Anthropic, wake: string, now: number, pay: Pay): Promise<void> {
  if (!newsDue(ledger.state.news?.at ?? null, now, ctl.cfg.newsEveryMinutes, wake)) return;
  try {
    const previous = ledger.state.news;
    const m = await anthropic.messages.create(newsParams(now, previous));
    pay(NEWS_MODEL, m.usage, "news");
    const digest = assembleDigest(text(m));
    const flips = narrativeFlips(previous?.text ?? null, digest);
    if (digest) ledger.setNews(digest, flips.length ? `narrative flip: ${flips.join(", ")}` : null);
  } catch (e) {
    console.error("news digest failed:", (e as Error).message);
  }
}

/** Ask the cheap screener whether this wake-up needs the decider. An unreadable answer counts as no. */
async function screen(anthropic: Anthropic, snapshotText: string, pay: Pay): Promise<{ escalate: boolean; reason: string } | null> {
  try {
    const m = await anthropic.messages.create(screenerParams(snapshotText));
    pay(SCREENER_MODEL, m.usage, "screen");
    return parseScreen(text(m));
  } catch (e) {
    console.error("screener failed:", (e as Error).message);
    return null;
  }
}

type Pay = (model: PricedModel, usage: Usage, kind?: string) => number;
let lastMode: string = "ok";

/**
 * One wake-up. Cheap path: build a snapshot in code, ask the Haiku screener. Only an escalation (forced by a fill, a stop near price, a manual tick,
 * stale entries or a long quiet spell, or chosen by the screener) runs the decider. Returns null when nothing was decided, so no tick is reported.
 */
export async function tick(anthropic: Anthropic, desk: DeskClient, wake = "scheduled"): Promise<Partial<Heartbeat> | null> {
  const nowMs = Date.now(), cfg = ctl.cfg;
  const mode = ledger.mode(cfg.dailyBudgetUsd);
  if (mode !== lastMode) { lastMode = mode; journal(`BUDGET ${mode}: ${ledger.info(cfg.dailyBudgetUsd).spentUsd} of ${cfg.dailyBudgetUsd} USD spent today (UTC)`); }
  if (mode === "exhausted") return null; // exchange-side stops protect positions until midnight UTC

  let spent = 0;
  const pay: Pay = (model, u, kind) => {
    const c = callCost(model, u);
    spent += c;
    ledger.add(c, kind === "screen" ? "screen" : undefined);
    console.log(`call ${kind ?? "decide"} ${model} in=${u.input_tokens} cache_read=${u.cache_read_input_tokens ?? 0} cache_write=${u.cache_creation_input_tokens ?? 0} out=${u.output_tokens} $${c.toFixed(4)} (today $${ledger.state.usd.toFixed(3)} of ${cfg.dailyBudgetUsd})`);
    return c;
  };

  const playbook = readFileSync(PLAYBOOK, "utf8");
  const [state, candles] = await Promise.all([
    desk.state(),
    Promise.all(ASSET_IDS.map(async (a) => summarizeAsset(a, Object.fromEntries(await Promise.all(INTERVALS.map(
      (iv) => fetchCandles(a, iv, CANDLE_HOURS[iv]).then((rows) => [iv, rows] as const, () => [iv, []] as const)))))))
  ]);
  const stale = staleSetups(state.orders, state.mids, state.positions, nowMs, cfg, flaggedStale).map(staleLine);
  if (mode === "ok") await refreshNews(anthropic, wake, nowMs, pay);

  const last = ledger.state.lastEscalationAt;
  const snapshotText = buildSnapshot({
    now: nowMs, wake, state, candles, stale, thesis: loadThesis(playbook), lastDecision: tail(1), news: ledger.state.news?.text ?? null,
    sinceEscalationMin: last === null ? null : Math.floor((nowMs - last) / 60_000), aggressiveness: cfg.aggressiveness,
  });
  let why = forcedEscalation({ wake, mode, state, staleCount: stale.length, lastEscalationAt: last, now: nowMs, maxQuietHours: cfg.maxQuietHours, flip: ledger.state.pendingFlip });
  if (mode === "ok") ledger.clearFlip(); // one shot: whatever decides this wake-up, the flip has been seen
  if (!why && mode === "ok") {
    const v = await screen(anthropic, snapshotText, pay);
    if (v?.escalate) why = `screener: ${v.reason}`;
    else console.log(`${new Date(nowMs).toISOString()} wake="${wake}" screener: hold${v?.reason ? ` (${v.reason})` : ""}`);
  }
  if (!why) return null;
  ledger.escalated();

  const left = END.getTime() - nowMs;
  const user =
    `Competition ends in ${Math.floor(left / 86_400_000)}d ${Math.floor((left % 86_400_000) / 3_600_000)}h. Escalated because: ${why}\n\n${snapshotText}\n\n` +
    `Full thesis (THESIS.md, may be stale):\n${loadThesis(playbook)}\n\nRecent journal:\n${tail(15)}\nDecide now.`;
  const bigMove = isBigMove(wake);
  const runner = anthropic.beta.messages.toolRunner(deciderParams({
    model: cfg.deciderModel, effort: cfg.deciderEffort, system: systemPrompt(cfg, playbook), user,
    tools: [
      ...makeTools({ client: desk, dry: ctl.dry, paused: () => ctl.paused, journal, thesisFile: THESIS, seed: state, target: () => ctl.cfg.targetLeverage }).map((t) => betaZodTool({ name: t.name, description: t.description, inputSchema: t.inputSchema, run: t.run })),
      ...(bigMove ? [{ type: "web_search_20260209" as const, name: "web_search" as const, max_uses: 2 }] : []), // only a big move gets the live web; otherwise the news digest is enough
    ],
  }));

  let iterations = 0, input = 0, cacheWrite = 0, cached = 0, output = 0, searches = 0, thesisUpdates = 0;
  let final: Anthropic.Beta.BetaMessage | undefined;
  for await (const message of runner) {
    iterations++;
    input += message.usage.input_tokens;
    cacheWrite += message.usage.cache_creation_input_tokens ?? 0;
    cached += message.usage.cache_read_input_tokens ?? 0;
    output += message.usage.output_tokens;
    pay(priced(message.model, cfg.deciderModel), message.usage); // paid as each turn lands, so a later error cannot lose the spend
    for (const b of message.content) {
      if (b.type === "server_tool_use" && b.name === "web_search") searches++;
      if (b.type === "tool_use" && b.name === "update_thesis") thesisUpdates++;
    }
    final = message;
  }
  if (final?.stop_reason === "refusal") journal(`tick refused: ${JSON.stringify(final.stop_details)}`);
  else if (final?.stop_reason === "tool_use" || final?.stop_reason === "pause_turn") journal(`tick stopped at the ${DECIDER_MAX_TURNS}-turn cap`);
  console.log(`${new Date(nowMs).toISOString()} wake="${wake}" escalated=${why} stop=${final?.stop_reason} turns=${iterations} in=${input + cacheWrite} cache_read=${cached} out=${output} searches=${searches} thesis_updates=${thesisUpdates} cost=$${spent.toFixed(4)}`);
  return {
    at: new Date().toISOString(), // when the tick finished, so a resent report is recognisable
    wake,
    decision: final ? text(final).slice(0, TEXT_MAX.decision) : undefined,
    stopReason: final?.stop_reason ?? null,
    tokens: { in: input, out: output, cacheRead: cached, cacheWrite }, searches, thesisUpdates,
    thesis: loadThesis(playbook).slice(0, TEXT_MAX.thesis),
    journalTail: tail(40).slice(-TEXT_MAX.journalTail),
    costUsd: Math.round(spent * 1e4) / 1e4,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wake baseline, taken after a tick so the agent's own fills do not wake it again. */
async function snapshot(desk: DeskClient): Promise<Snap> {
  for (;;) {
    try {
      const [mids, { positions }] = await Promise.all([fetchMids(), fetchDesk(desk)]);
      return { at: Date.now(), mids, positions };
    } catch (e) {
      console.error("snapshot failed, retrying:", (e as Error).message);
      await sleep(ctl.cfg.pollSeconds * 1000);
    }
  }
}

/** Cheap loop, no LLM: allMids every pollSeconds, desk state every STATE_MS. Resolves with the reason to tick. Paused = idle. */
async function waitForWake(desk: DeskClient, last: Snap): Promise<string> {
  let positions = last.positions, levels: Level[] = [], stateAt = 0, polledAt = Date.now();
  for (;;) {
    await sleep(IDLE_MS);
    if (ctl.manualWake()) return "manual"; // drops a request seen while paused
    if (ctl.paused) continue; // heartbeats keep flowing; on resume the old baseline reports what moved meanwhile
    if (Date.now() - polledAt < ctl.cfg.pollSeconds * 1000) continue;
    polledAt = Date.now();
    try {
      const at = polledAt, mids = await fetchMids();
      if (at - stateAt >= STATE_MS) {
        ({ positions, levels } = await fetchDesk(desk));
        stateAt = at;
      }
      const { tickSeconds: tickSec, movePct, nearPct, minGapSeconds: minGapSec } = ctl.cfg;
      const reason = wakeReason({ tickSec, movePct, nearPct, minGapSec }, last, { at, mids, positions }, levels);
      if (reason) return reason;
    } catch (e) {
      console.error("poll failed:", (e as Error).message); // transient: keep polling, the scheduled tick still comes
    }
  }
}

/** Liveness for hosts that pause idle servers: an external pinger keeps the VM awake. Answers {ok:true} only, no account data. */
function serveHealth() {
  if (!process.env.PORT || ONCE) return;
  Bun.serve({ port: Number(process.env.PORT), hostname: "0.0.0.0", fetch: () => Response.json({ ok: true }) });
  // ponytail: self-ping through the public URL so the host sees traffic; drop if the host gets an always-on option
  const self = process.env.PUBLIC_URL;
  if (self) setInterval(() => fetch(self, { signal: AbortSignal.timeout(10_000) }).catch(() => {}), 25_000);
}

async function main() {
  mkdirSync(STATE_DIR, { recursive: true });
  serveHealth();
  const anthropic = new Anthropic();
  const desk = clientFromEnv(); // one client, so one login for the whole process
  ledger = createLedger(join(STATE_DIR, "spend.json"));
  ctl = createControl(desk, ENV_DRY, { stateFile: CONFIG_FILE, offline: ONCE, journal, budget: () => ledger.info(ctl.cfg.dailyBudgetUsd) });
  console.log(`config source: ${await ctl.start()}`); // desk down: saved config, else paused
  setInterval(() => void ctl.beat(), BEAT_MS / 3).unref(); // throttled to BEAT_MS; keeps the card live through long ticks
  let wake: string | null = "startup";
  while (Date.now() < END.getTime()) {
    if (wake && !ctl.paused) { // checked right before the tick: a pause that landed while waiting wins
      try {
        await ctl.beat((await tick(anthropic, desk, wake)) ?? undefined, true); // null = nothing decided: only a light beat
      } catch (e) {
        // Keep the loop alive; exchange-side SL/TP protect positions meanwhile.
        const msg = `${(e as Error).name}: ${String((e as Error).message).slice(0, 200)}`;
        try { journal(`tick error: ${msg}`); } catch { /* unwritable state dir */ }
        console.error("tick error:", msg);
        await ctl.beat({ at: new Date().toISOString(), wake, stopReason: `error: ${msg}`.slice(0, TEXT_MAX.stopReason) }, true);
      }
    }
    if (ONCE) return;
    wake = await waitForWake(desk, await snapshot(desk));
  }
}

if (import.meta.main) await main();
