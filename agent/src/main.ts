import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { noteIssue, resolveIssue, stateIssues, writeAtomic } from "./atomic.js";
import { join } from "node:path";
import { clientFromEnv, type DeskClient, type Heartbeat, type Order, type Position } from "../../client/src/index.js";
import { TEXT_MAX } from "../../backend/src/limits.js";
import { callCost, createLedger, PRICES, type LedgerHandle, type PricedModel, type Usage } from "./budget.js";
import { atr1h, createAtrBook, INTERVALS, fetchCandles, isBigMove, newsDue, staleLine, staleSetups, summarizeAsset } from "./context.js";
import { BEAT_MS, createControl, type Control } from "./control.js";
import { settingsText, systemPrompt } from "./prompt.js";
import { addStats, runTier } from "./run.js";
import { cancelReviewParams, NEWS_MODEL, newsParams, SCREENER_MODEL, screenerParams, reviewParams, triageParams } from "./requests.js";
import { createWireBook, parseTriage, TRIAGE_MAX, triageList, WIRE_REVIEW_MS } from "./wire.js";
import { assembleDigest, narrativeFlips, withoutEvents } from "./narrative.js";
import { eventLine, parseEvents } from "./events.js";
import { detectCloses, detectStopouts, snapshotSeen } from "./entries.js";
import { decide } from "./decide.js";
import { nextSessions } from "./sessions.js";
import { anyActive, justOpened, quietAssets, regimeLine, regimes, sessionKey } from "./regime.js";
import { createFingerprintStore, fingerprint, skipReason } from "./gate.js";
import { createChaser, createChaseStore, parseBias, type ChaseStore } from "./chase.js";
import { levelsInReach, thesisLevels } from "./levels.js";
import { createFlow } from "./flow.js";
import { createFeedCache, feedLines, feedsFromEnv, fetchFeeds, newsJournalLine, WIRE_PREFIX } from "./rss.js";
import { biasLine, bookLines, createDutyRun, dutiesOf, dutyBlocks, heldSide, levelsLines, raceLine, reviewInput, volFollowUp, volSignals, volsOf, volWake, VOL_RETRY_MS, type VolSignal } from "./vol.js";
import { closedOnly } from "../../backend/src/candles.js";
import { COMP_END, createRace } from "./race.js";
import { applyTune, TUNE_KEYS, TUNES_PER_DAY, type TuneCfg } from "./tune.js";
import { dedupeStale, wakeBrackets } from "./ladder.js";
import { createUpkeep, findBrackets } from "./upkeep.js";
import { notify, positionAlert, setNotifyDry } from "./notify.js";
import { buildSnapshot, parseScreen, triggers } from "./screen.js";
import { capReached, createSoftGate } from "./soft.js";
import { createBreakevenStore, runBreakevens, type BreakevenStore } from "./breakeven.js";
import { ASSET_IDS, labelOf, type AssetId } from "../../backend/src/assets.js";
import { journalTo, makeTools, type EntryRules } from "./tools.js";
import { classifyWake, fetchDesk, fetchMids, levelsOf, unarm, wakeReason, type Level, type Snap } from "./wake.js";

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
const END = new Date(COMP_END); // the competition end (race.ts)

let ctl!: Control; // set in main(), so importing this module has no side effects
let ledger!: LedgerHandle; // spend per UTC day, also set in main()
const journal = journalTo(JOURNAL, () => ctl.dry());
const tail = (n: number) => (existsSync(JOURNAL) ? readFileSync(JOURNAL, "utf8").split("\n").filter(Boolean).slice(-n).join("\n") : "");

/** THESIS.md is seeded once from the Thesis + Levels sections of the playbook. */
function loadThesis(playbook: string): string {
  if (!existsSync(THESIS)) writeAtomic(THESIS, (playbook.match(/## Thesis[\s\S]*?(?=\n## Live setups)/)?.[0] ?? "## Thesis\n(none yet)") + "\n");
  return readFileSync(THESIS, "utf8");
}

const CANDLE_HOURS = { "1h": 96, "4h": 336, "1d": 720 } as const;
const flaggedStale = new Map<string, number>(); // orderId -> when it was last flagged stale, so one order is not re-flagged every tick

const text = (m: { content: { type: string; text?: string }[] }) => m.content.flatMap((b) => (b.type === "text" ? [b.text ?? ""] : [])).join("\n").trim();

const feeds = createFeedCache(() => fetchFeeds(feedsFromEnv()));
const WIRE_POLL_MS = 60_000; // the wire is read this often while waiting (the feed cache keeps the network calls to one round per 5 minutes)
const wire = createWireBook(); // every headline, kept until the senior has read it

/**
 * Refresh the news digest when it is due (Haiku + web search, <= 8 lines): on the schedule or on a big move. Every digest is journaled. A failure keeps the old digest.
 * The digest is background (and the source of the event calendar): it no longer decides which headlines matter. That is the triage agent's call, and the senior reads every headline.
 */
async function refreshNews(anthropic: Anthropic, wake: string, now: number, pay: Pay): Promise<void> {
  try {
    const reason = newsDue(ledger.state.news?.at ?? null, now, ctl.cfg.newsEveryMinutes, wake);
    if (!reason) return;
    const items = await feeds(now);
    const previous = ledger.state.news;
    const m = await anthropic.messages.create(newsParams(now, previous, feedLines(items, now - 6 * 3_600_000)));
    pay(NEWS_MODEL, m.usage, "news");
    const digest = assembleDigest(text(m));
    const flips = narrativeFlips(previous?.text ?? null, digest);
    if (digest) {
      ledger.setNews(digest, flips.length ? `narrative flip: ${flips.join(", ")}` : null);
      ledger.addEvents(parseEvents(digest));
      journal(newsJournalLine(reason, digest));
    }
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
/** Books one call's cost in the ledger and logs it. */
const charge: Pay = (model, u, kind) => {
  const c = callCost(model, u);
  ledger.add(c, kind === "screen" ? "screen" : undefined);
  console.log(`call ${kind ?? "decide"} ${model} in=${u.input_tokens} cache_read=${u.cache_read_input_tokens ?? 0} cache_write=${u.cache_creation_input_tokens ?? 0} out=${u.output_tokens} $${c.toFixed(4)} (today $${ledger.state.usd.toFixed(3)} of ${ctl.cfg.dailyBudgetUsd})`);
  return c;
};

const bookText = (positions: Position[], orders: Order[]) =>
  [...positions.map((p) => `${labelOf(p.asset)} ${p.positionSide} ${p.quantity} @${p.entryPrice}`), ...orders.filter((o) => !o.reduceOnly).map((o) => `${labelOf(o.asset)} ${o.side} ${o.type} ${o.price ?? o.triggerPrice ?? "-"} resting`)].join("; ") || "flat, no resting orders";

/**
 * The wire, read while waiting. New headlines go to the triage agent (the manager model, one cheap call per new batch): the ones it flags, unless their story
 * already woke the senior, wake the senior now. Everything else waits in the wire book for the senior's next run. A headline unread for WIRE_REVIEW_MS forces a review run.
 * The triage agent only adds wakes: it never removes a headline from the senior's view.
 */
async function wireWake(anthropic: Anthropic, now: number, book: { positions: Position[]; orders: Order[] }): Promise<string | null> {
  const fresh = wire.ingest(await feeds(now), now);
  if (fresh.length) {
    const batch = fresh.slice(0, TRIAGE_MAX);
    try {
      let thesis = "";
      try { thesis = loadThesis(readFileSync(PLAYBOOK, "utf8")).replace(/\s+/g, " ").slice(0, 800); } catch { /* the triage works without it */ }
      const m = await anthropic.messages.create(triageParams(ctl.cfg.managerModel, { list: triageList(batch), book: bookText(book.positions, book.orders), thesis, recentWoke: wire.recentWoke(now), now }));
      charge(ctl.cfg.managerModel, m.usage, "triage");
      const hits = parseTriage(text(m), batch.length).map((h) => ({ it: batch[h.n - 1]!, why: h.why })).filter((h) => !wire.repeat(h.it)); // one story wakes the senior once
      for (const h of hits) wire.flag(h.it, h.why, now);
      if (hits.length) return `${WIRE_PREFIX}${hits.map((h) => `${h.it.title.slice(0, 120)} (${h.why})`).join("; ").slice(0, 400)}`;
    } catch (e) {
      console.error("wire triage failed:", (e as Error).message); // the headlines stay unread: the senior still gets them at its next run or the review
    }
  }
  const due = wire.reviewDue(now);
  return due ? `${WIRE_PREFIX}review: ${due} headlines unread by the senior for ${Math.round(WIRE_REVIEW_MS / 60_000)}+ min` : null;
}

let upkeepWake: string | null = null; // set by the upkeep pass when it cannot fix a stop itself: the next poll wakes the decider
const thesisSeen = new Map<string, string>(); // thesis level -> the session window it last woke us in
let lastEval!: ReturnType<typeof createFingerprintStore>; // what the last LLM evaluation looked at; set in main()
const armed = new Set<string>(); // levels already announced by an approach wake (re-armed when price moves away)
/** 1h ATR14 per asset (candles cached 15 min). A failure shows as degraded in the heartbeat and backs the asset off for 5 min; a value older than 2h is dropped. */
const atrIssue = (a: string) => `candles unavailable for ${labelOf(a)}: ATR wakes fall back to percent rules`;
const atrBook = createAtrBook((a) => atr1h(a), { onFail: (a) => noteIssue(atrIssue(a)), onOk: (a) => resolveIssue(atrIssue(a)) });
const atrs = () => atrBook(ASSET_IDS);
const regimeNow = () => regimes(Date.now(), ledger.state.events);
/** The thesis table's levels, from THESIS.md (seeded from the playbook). */
const thesisLevelsNow = (mids: Record<string, number>): Level[] => { try { return thesisLevels(loadThesis(readFileSync(PLAYBOOK, "utf8")), mids); } catch { return []; } };

const gate = createSoftGate();
const flow = createFlow(); // funding / open interest / book from Hyperliquid, with its own OI history ring
let race!: ReturnType<typeof createRace>; // the standings through the desk; set in main()
const escalationTimes: number[] = []; // when the LLM was last woken, for the hourly cap
let breakevens!: BreakevenStore; // set in main()
let upkeep!: ReturnType<typeof createUpkeep>; // set in main()
let chases!: ChaseStore; // set in main()
let chaser!: ReturnType<typeof createChaser>; // set in main()
const missedAt = new Map<string, number>(); // resting entry -> when its "missed fill" last woke us

/** The entry rules, read live from the desk config and the ledger. */
const entryRules = (): EntryRules => ({
  cfg: () => ctl.cfg,
  blackout: () => ledger.blackout(),
  events: () => ledger.state.events,
  entriesToday: () => ledger.state.entriesToday,
  reserveEntry: () => ledger.reserveEntry(ctl.cfg.maxNewEntriesPerDay),
  releaseEntry: () => ledger.releaseEntry(),
  lastStopoutAt: (asset) => ledger.state.stopouts[asset] ?? null,
  digest: () => ledger.state.news?.text ?? null,
  logEntry: (e) => ledger.logEntry(e),
  rungs: { of: (id) => ledger.rungOf(id), record: (ids, rung) => ledger.recordRungs(ids, rung) },
  recentOutcomes: () => [...ledger.state.outcomes].reverse(), // newest first
  standing: () => race?.standing() ?? null, // race is set in main(), after this object is built
  bias: () => (existsSync(JOURNAL) ? parseBias(readFileSync(JOURNAL, "utf8")) : null),
  regime: (asset: AssetId) => regimeNow()[asset],
});

/** Wake self-tuning: the settings go through the desk's config, like an edit in the Agent tab. */
const tuneCtx = (desk: DeskClient) => ({
  cfg: (): TuneCfg => Object.fromEntries(TUNE_KEYS.map((k) => [k, ctl.cfg[k]])) as TuneCfg,
  anyActive: () => anyActive(regimeNow()),
  used: () => ledger.state.tunesToday,
  reserve: () => ledger.reserveTune(TUNES_PER_DAY),
  release: () => ledger.releaseTune(),
  apply: async (patch: Partial<TuneCfg>) => { await applyTune(desk, patch); notify({ priority: "default", tags: ["gear"], title: "Wake settings tuned", body: Object.entries(patch).map(([k, v]) => `${k}=${v}`).join(", ") }); await ctl.beat(undefined, true); }, // the heartbeat reply brings the saved config back
});

export interface TickResult {
  /** The tick report for the desk, or null when nothing was decided. */
  beat: Partial<Heartbeat> | null;
  /** The wake was dealt with. False when the budget, the hourly cap or an exhausted state dropped it: its scheduled moments stay pending and are retried. */
  handled: boolean;
}

/**
 * One wake-up. Cheap path: build a snapshot in code and ask the Haiku screener. HARD triggers (a fill, a manual tick, a scheduled event or session window, a
 * narrative flip, a move of 0.8%+) run the senior decider at once. SOFT ones (stop or level near price, stale entries, small moves, the quiet backstop) are debounced
 * and, when they fire or the screener asks, run the cheaper manager, which can hand over to the senior. See `decide` for the hourly cap.
 */
export async function tick(anthropic: Anthropic, desk: DeskClient, wake = "scheduled"): Promise<TickResult> {
  const nowMs = Date.now(), cfg = ctl.cfg;
  if (wake === "manual" && ledger.corrupt) { ledger.recover(); journal("spend file was unreadable: the user's tick restarted the budget at $0"); }
  const mode = ledger.mode(cfg.dailyBudgetUsd);
  if (mode !== lastMode) {
    lastMode = mode;
    const spentTxt = `${ledger.info(cfg.dailyBudgetUsd).spentUsd} of ${cfg.dailyBudgetUsd} USD spent today (UTC)`;
    journal(`BUDGET ${mode}: ${spentTxt}`);
    if (mode === "exhausted") notify({ priority: "urgent", tags: ["moneybag"], title: "Daily LLM budget exhausted", body: `${spentTxt}. No decisions until midnight UTC; exchange-side stops still protect positions` });
    else if (mode === "restricted") notify({ priority: "default", tags: ["moneybag"], title: "Daily LLM budget restricted", body: `${spentTxt}. Only fills escalate now` });
  }
  if (mode === "exhausted") { unarm(wake, armed, thesisSeen); return { beat: null, handled: false }; } // exchange-side stops protect positions until midnight UTC

  let spent = 0;
  const pay: Pay = (model, u, kind) => { const c = charge(model, u, kind); spent += c; return c; };

  const playbook = readFileSync(PLAYBOOK, "utf8");
  const [state, candles] = await Promise.all([
    desk.state(),
    Promise.all(ASSET_IDS.map(async (a) => summarizeAsset(a, Object.fromEntries(await Promise.all(INTERVALS.map(
      (iv) => fetchCandles(a, iv, CANDLE_HOURS[iv]).then((rows) => [iv, rows] as const, () => [iv, []] as const)))))))
  ]);
  ledger.pruneRungs(state.orders.map((o) => o.orderId)); // only the entries still resting keep a rung
  const reg = regimeNow(), quiet = quietAssets(reg, [...state.positions, ...state.orders]); // an asset with a position or order is never quiet for triggers
  // Nothing material changed since the last LLM evaluation (a scheduled tick), or a restart with the same orders and positions: skip the LLM and record a free tick.
  const thesisText = loadThesis(playbook);
  const evalFp = () => fingerprint({ now: nowMs, state, newsAt: ledger.state.news?.at ?? null, thesisText, windows: regimeLine(reg) });
  const skip = skipReason(lastEval.get(), evalFp(), { wake, maxIdleMin: cfg.maxIdleMin, atr: await atrs(), movePct: cfg.movePct });
  if (skip) {
    journal(skip);
    return { handled: true, beat: { at: new Date().toISOString(), wake, decision: skip, stopReason: null, tokens: { in: 0, out: 0, cacheRead: 0 }, costUsd: 0 } };
  }
  const stale = dedupeStale(staleSetups(state.orders, state.mids, state.positions, nowMs, { ...cfg, tickSeconds: anyActive(reg) ? cfg.activeTickSeconds : cfg.quietTickSeconds }, flaggedStale, quiet).map((s) => ({ orderId: s.orderId, asset: s.asset, text: staleLine(s) })), state.orders);
  if (mode === "ok") await refreshNews(anthropic, wake, nowMs, pay);

  const last = ledger.state.lastEscalationAt;
  const trig = triggers({ wake, mode, state, stale, lastEscalationAt: last, now: nowMs, maxQuietHours: cfg.maxQuietHours, nearPct: cfg.nearPct, flip: ledger.state.pendingFlip, quiet, restingEntry: new Set(state.orders.filter((o) => o.reduceOnly !== true && o.type === "limit").map((o) => o.asset)) });
  if (mode === "ok") ledger.clearFlip(); // one shot: whatever decides this wake-up, the flip has been seen
  const hardNow = trig.some((t) => t.tier === "hard");
  const gateAllowed = mode === "ok" && !capReached(escalationTimes, nowMs, cfg.maxEscalationsPerHour) && !hardNow;
  const soft = gate.evaluate(trig.filter((t) => t.tier === "soft"), nowMs, cfg, gateAllowed);
  const be = Object.values(breakevens.all()).map((p) => `breakeven armed: ${p.asset} ${p.side} at ${p.at} (stop to entry when crossed)`);
  // plan wakes (T-90 of a session or event) also get the levels within reach of price this session
  const planWake = classifyWake(wake).some((w) => (w.kind === "session" || w.kind === "event") && /T-\d/.test(w.text));
  const reach = planWake ? levelsInReach([...levelsOf(state.orders), ...thesisLevelsNow(state.mids)], state.mids, await atrs(), labelOf) : null;
  const snapshotText = buildSnapshot({
    now: nowMs, wake, state, candles, stale: stale.map((s) => s.text), thesis: loadThesis(playbook), lastDecision: tail(5).split("\n").filter((l) => !l.includes("]: NEWS (")).at(-1) ?? "", news: ledger.state.news ? withoutEvents(ledger.state.news.text) : null, upcoming: [...ledger.upcoming(3).map((e) => `event: ${eventLine(e, nowMs)}`), ...nextSessions(nowMs, 2).map((s) => `session: ${s.at} ${s.name} (${s.markets})`)],
    sinceEscalationMin: last === null ? null : Math.floor((nowMs - last) / 60_000), aggressiveness: cfg.aggressiveness, watch: soft.waiting, breakevens: be, reach,
  });

  const d = decide({ triggers: trig, mode, escalationTimes, now: nowMs, maxPerHour: cfg.maxEscalationsPerHour, gate: soft });
  let { tier, why } = d;
  if (d.dropped || mode !== "ok") unarm(wake, armed, thesisSeen); // an approach that reached no model is announced again
  if (d.dropped) console.log(`${new Date(nowMs).toISOString()} wake="${wake}" hourly cap (${cfg.maxEscalationsPerHour}) reached: not escalating (${why})`);
  if (!tier && d.needsScreen) {
    const v = await screen(anthropic, snapshotText, pay);
    lastEval.set(evalFp()); // the screener looked at this state
    if (v?.escalate) { tier = "manager"; why = `screener: ${v.reason}`; }
    else console.log(`${new Date(nowMs).toISOString()} wake="${wake}" screener: hold${v?.reason ? ` (${v.reason})` : ""}`);
  }
  if (!tier) return { beat: null, handled: !d.dropped };
  escalationTimes.push(nowMs);

  const tickStart = new Date().toISOString();
  const left = END.getTime() - nowMs;
  const [flowText, raceText] = await Promise.all([flow.block({ // only now, for the run that will read them: never throw, a failure reads "flow: unavailable" / "race: unavailable"
    book: new Set([...state.positions.map((p) => p.asset), ...state.orders.map((o) => o.asset)]),
    orderPxs: state.orders.map((o) => Number(o.price ?? o.triggerPrice)).filter((p) => p > 0),
  }), race.block()]);
  const duties = dutiesOf(wake), required = duties.length ? createDutyRun(duties) : undefined; // volatility wakes and T-90 event wakes of this tick: a decision is required on each
  const header = `Competition ends in ${Math.floor(left / 86_400_000)}d ${Math.floor((left % 86_400_000) / 3_600_000)}h. Escalated because: ${why}\n\n${duties.length ? dutyBlocks(duties).join("\n") + "\n\n" : ""}${settingsText(cfg)}\n\n${snapshotText}\n\n${flowText}\n\n${raceText}\n\n` +
    `Full thesis (THESIS.md, may be stale):\n${loadThesis(playbook)}\n\n${wire.block()}\n\nRecent journal:\n${tail(15)}\n`;
  const wireAt = Date.now(); // the senior, if it runs, reads the wire up to here
  const baseTools = (seed?: typeof state) => makeTools({ client: desk, dry: ctl.dry, paused: () => ctl.paused, journal, thesisFile: THESIS, seed, breakeven: breakevens, rules: entryRules(), duties: required, chase: chases, tune: ONCE ? undefined : tuneCtx(desk),
    reviewCancel: async (input) => { const m = await anthropic.messages.create(cancelReviewParams(cfg.managerModel, input)); pay(cfg.managerModel, m.usage, "cancel-review"); return text(m); } })
    .map((t) => betaZodTool({ name: t.name, description: t.description, inputSchema: t.inputSchema, run: t.run }));
  const ranTier = tier;
  const tierIn = {
    tier: ranTier, cfg, system: systemPrompt(playbook), header, pay, journal, state,
    tools: baseTools,
    canHandOff: () => ledger.mode(cfg.dailyBudgetUsd) === "ok",
    // only a big move gets the live web on the senior run; otherwise the news digest is enough
    seniorExtra: isBigMove(wake) ? [{ type: "web_search_20260209" as const, name: "web_search" as const, max_uses: 2 }] : [],
  };
  let run = await runTier(anthropic, tierIn);
  if (required) { // journal what became of each duty; a refusal the code could not verify (or none) is reviewed, and a rejected one sends the decider back once, in this tick
    try {
      if (duties.some((d) => d.trigger === "event")) { // an event plan also stands when a position or resting entry already sits on the thesis side
        const [held, bias] = [await desk.state(), existsSync(JOURNAL) ? parseBias(readFileSync(JOURNAL, "utf8")) : null];
        for (const d of duties) if (d.trigger === "event" && heldSide(held, d.asset, bias === "long" || bias === "short" ? bias : null)) required.standing.add(d.asset);
      }
      await volFollowUp({
        run: required, on: cfg.volReview, journal,
        budgetOk: () => ledger.mode(cfg.dailyBudgetUsd) === "ok",
        review: async (d, decline) => {
          const [fresh, journalText] = [await desk.state(), existsSync(JOURNAL) ? readFileSync(JOURNAL, "utf8") : ""];
          const m = await anthropic.messages.create(reviewParams(cfg.managerModel, reviewInput({ duty: d, decline, levels: levelsLines(loadThesis(playbook)), bias: biasLine(journalText), book: bookLines(fresh, d.asset), race: raceLine(race.standing()) })));
          pay(cfg.managerModel, m.usage, "vol-review");
          return text(m);
        },
        rerun: async (prefix) => { run = addStats(run, await runTier(anthropic, { ...tierIn, header: `${prefix}${header}`, state: await desk.state() })); }, // a fresh state: the seed of the first get_state must not predate the first run's orders
      });
    } catch (e) {
      journal(`follow-up of the required decisions failed: ${String((e as Error).message).slice(0, 200)}`);
    }
  }
  if (run.seniorRan) wire.read(wireAt);
  lastEval.set(evalFp());
  ledger.escalated(); // only now: a run that threw above leaves lastEscalationAt and the count alone
  const { final, iterations, input, cacheWrite, cached, output, searches, thesisUpdates } = run;
  if (final?.stop_reason === "refusal") journal(`tick refused: ${JSON.stringify(final.stop_details)}`);
  else if (final?.stop_reason === "tool_use" || final?.stop_reason === "pause_turn") journal(`tick stopped at the turn cap`);
  console.log(`${new Date(nowMs).toISOString()} wake="${wake}" tier=${tier} escalated=${why} stop=${final?.stop_reason} turns=${iterations} in=${input + cacheWrite} cache_read=${cached} out=${output} searches=${searches} thesis_updates=${thesisUpdates} advice=${run.advice ?? 0} senior=${!!run.seniorRan} cost=$${spent.toFixed(4)}`);
  return {
    handled: true,
    beat: {
      at: new Date().toISOString(), // when the tick finished, so a resent report is recognisable
      wake,
      decision: final ? text(final).slice(0, TEXT_MAX.decision) : undefined,
      stopReason: final?.stop_reason ?? null,
      tokens: { in: input, out: output, cacheRead: cached, cacheWrite }, searches, thesisUpdates,
      thesis: loadThesis(playbook).slice(0, TEXT_MAX.thesis),
      journalTail: tail(40).slice(-TEXT_MAX.journalTail),
      costUsd: Math.round(spent * 1e4) / 1e4,
      entries: ledger.state.entryLog.filter((e) => e.at >= tickStart),
    },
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

async function breakevenPass(desk: DeskClient, cached: { positions: Position[]; orders: Order[] }, mids: Record<string, number>) {
  const move = makeTools({ client: desk, dry: ctl.dry, paused: () => ctl.paused, journal, thesisFile: THESIS }).find((t) => t.name === "move_stop")!;
  const say = (line: string) => { // the breakeven pass reports through the journal; a done move is also a phone alert
    journal(line);
    const m = line.match(/^BREAKEVEN (\S+) (long|short): price crossed (\S+), stop to entry (\S+)( \(dry run, not sent\))?$/);
    if (m) notify({ priority: "high", tags: ["shield"], title: `${labelOf(m[1]!)} ${m[2]} breakeven`, body: `price crossed ${m[3]}: stop moved to the entry ${m[4]}` });
  };
  try {
    await runBreakevens({ store: breakevens, moveStop: (a) => move.run(a), fresh: async () => { const s = await desk.state(); return { positions: s.positions, orders: s.orders }; }, journal: say }, cached, mids);
  } catch (e) {
    console.error("breakeven pass failed:", (e as Error).message);
  }
}

/** Cheap loop, no LLM: allMids every pollSeconds, desk state every STATE_MS. Resolves with the reason to tick. Paused = idle. */
/** What woke the agent, and the scheduled moments (event / session keys) it covers: they are marked done only once the tick for them has completed. */
interface Wake { wake: string; keys: string[]; /** the assets whose volatility wake this is: marked fired once its tick completes, retried if it does not */ vols?: string[] }

const volNext = new Map<string, number>(); // asset -> the earliest time its 1h candles are read again: once per closed candle, or after a failure
/** The volatility signals on the last closed 1h candle of each asset. Reads the candles (free API) once per asset per closed candle. */
async function volWakes(now: number): Promise<VolSignal[]> {
  const { volExpansionAtr: k, volCooldownMin: cooldownMin } = ctl.cfg, out: VolSignal[] = [];
  await Promise.all(ASSET_IDS.map(async (asset) => {
    if (now < (volNext.get(asset) ?? 0)) return;
    try {
      const closed1h = closedOnly(await fetchCandles(asset, "1h", 48, { timeoutMs: 5_000 }), "1h", now), last = closed1h.at(-1);
      volNext.set(asset, last ? last.t + 2 * 3_600_000 : now + VOL_RETRY_MS); // the next candle closes then
      const s = volSignals({ asset, closed1h, now, k, lastFiredAt: ledger.state.volFiredAt[asset] ?? null, cooldownMin });
      if (s) out.push(s);
    } catch { volNext.set(asset, now + VOL_RETRY_MS); }
  }));
  return out;
}

async function waitForWake(anthropic: Anthropic, desk: DeskClient, last: Snap): Promise<Wake> {
  const lastPnl: Record<string, number> = {}; // last seen unrealized P&L per "asset side", for a close alert
  let positions = last.positions, levels: Level[] = [], thesis: Level[] = [], stateAt = 0, polledAt = Date.now(), full: Position[] = [], orders: Order[] = [];
  let wireAt = 0; // when the wire was last read
  for (;;) {
    await sleep(IDLE_MS);
    if (ctl.manualWake()) return { wake: "manual", keys: [] }; // drops a request seen while paused
    if (ctl.paused) continue; // heartbeats keep flowing; on resume the old baseline reports what moved meanwhile
    if (upkeepWake) { const w = upkeepWake; upkeepWake = null; return { wake: w, keys: [] }; }
    if (Date.now() - wireAt >= WIRE_POLL_MS && ledger.mode(ctl.cfg.dailyBudgetUsd) === "ok") {
      wireAt = Date.now();
      try { // a flagged headline or an overdue review wakes the senior: a non-"scheduled" wake is never skipped as "no material change"
        const w = await wireWake(anthropic, wireAt, { positions: full, orders });
        if (w) return { wake: w, keys: [] };
      } catch (e) { console.error("wire check failed:", (e as Error).message); }
    }
    const due = ledger.peekDue(); // scheduled catalysts and session windows, before (plan) and after (react); pending until their tick completes
    if (due.length) return { wake: due.map((d) => d.reason).join(" | "), keys: due.map((d) => d.key) };
    if (Date.now() - polledAt < ctl.cfg.pollSeconds * 1000) continue;
    polledAt = Date.now();
    try {
      const at = polledAt, mids = await fetchMids();
      void race.sample(); // not awaited: a hung leaderboard must not delay the stop/breakeven passes below. The standings, at most once an hour: keeps the history the race block's pace comes from
      await flow.sample(); // keeps the open interest history the flow block compares against (one call per 4 minutes at most)
      if (at - stateAt >= STATE_MS) {
        ({ positions, levels, full, orders } = await fetchDesk(desk));
        stateAt = at;
        thesis = thesisLevelsNow(mids);
        for (const [k, p] of Object.entries(Object.fromEntries(full.map((p) => [`${p.asset} ${p.positionSide}`, p])))) lastPnl[k] = Number(p.unrealizedPnl);
        const stopped = detectStopouts(ledger.state.seen, full, mids);
        ledger.recordOutcomes(detectCloses(ledger.state.seen, full, mids, stopped, at)); // every close, win or loss: the risk ladder reads the streak
        for (const asset of stopped) { // a position that ended at its stop: no quick re-entry
          ledger.recordStopout(asset);
          const was = ledger.state.seen.find((x) => x.asset === asset);
          notify({ priority: "high", tags: ["octagonal_sign"], title: `${labelOf(asset)} stopped out`, body: `${was?.side ?? ""} position ended at its stop; price ${mids[asset] ?? "-"}, last uPnL ${was?.unrealizedPnl ?? "-"}`.replace(/\s+/g, " ") });
        }
        ledger.setSeen(snapshotSeen(full, orders, mids));
      }
      await breakevenPass(desk, { positions: full, orders }, mids); // code, not LLM: a crossed breakeven moves the stop to the entry
      try { await chaser(); } catch (e) { console.error("chase pass failed:", (e as Error).message); } // code, not LLM: re-price or abandon the chases in flight
      try { await upkeep({ positions: full, orders }); } catch (e) { console.error("upkeep pass failed:", (e as Error).message); } // code, not LLM: stops and entries inside the liquidation buffer
      const { activeTickSeconds, quietTickSeconds, movePct, moveAtr, approachAtr, nearPct, minGapSeconds: minGapSec } = ctl.cfg;
      const reg = regimeNow(), atr = await atrs();
      const quiet = quietAssets(reg, [...full, ...orders]);
      const tickSec = anyActive(reg) ? activeTickSeconds : quietTickSeconds; // scheduled backstop: often while a market is active, rarely when all are quiet
      const reason = wakeReason({ tickSec, movePct, moveAtr, approachAtr, nearPct, minGapSec }, last, { at, mids, positions }, [...levels, ...thesis], { atr, quiet, armed, thesisSeen, sessionOf: (a) => sessionKey(at, a, ledger.state.events), brackets: wakeBrackets(findBrackets(orders)), missed: missedAt, justOpened: justOpened(at, ledger.state.events) });
      const vols = await volWakes(at);
      if (reason || vols.length) {
        const alert = reason && positionAlert(reason, mids, full, lastPnl); // opened / closed / changed: a phone alert from what this poll already holds
        if (alert) notify(alert);
        const wake = [reason, ...vols.map(volWake)].filter((w): w is string => !!w && !(w === "scheduled" && vols.length > 0)).join(" | ");
        return { wake, keys: [], vols: vols.map((v) => v.asset) };
      }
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
  breakevens = createBreakevenStore(join(STATE_DIR, "breakeven.json"));
  ctl = createControl(desk, ENV_DRY, { stateFile: CONFIG_FILE, offline: ONCE, journal, budget: () => ledger.info(ctl.cfg.dailyBudgetUsd), recentEntries: () => ledger.state.entryLog.slice(-5), sessions: () => nextSessions(Date.now(), 4), regime: () => regimeLine(regimeNow()), events: () => ledger.upcoming(5).map((e) => ({ at: new Date(e.t).toISOString().slice(0, 16) + "Z", name: e.name.slice(0, 100), markets: e.markets.slice(0, 100) })) });
  const moveStop = makeTools({ client: desk, dry: ctl.dry, paused: () => ctl.paused, journal, thesisFile: THESIS }).find((t) => t.name === "move_stop")!;
  race = createRace(() => desk.leaderboard());
  lastEval = createFingerprintStore(join(STATE_DIR, "last-eval.json"));
  chases = createChaseStore(join(STATE_DIR, "chases.json"));
  chaser = createChaser({ client: desk, store: chases, cfg: () => ctl.cfg, journal, fail: noteIssue, escalate: (why) => { upkeepWake ??= why; } });
  upkeep = createUpkeep({ client: desk, moveStop: (a) => moveStop.run(a), dry: ctl.dry, paused: () => ctl.paused, journal, fail: noteIssue, breakeven: breakevens, escalate: (why) => { upkeepWake ??= `upkeep: ${why}`; } });
  setNotifyDry(() => ctl.dry());
  console.log(`config source: ${await ctl.start()}`); // desk down: saved config, else paused
  setInterval(() => void ctl.beat(), BEAT_MS / 3).unref(); // throttled to BEAT_MS; keeps the card live through long ticks
  let next: Wake | null = { wake: "startup", keys: [] };
  while (Date.now() < END.getTime()) {
    let handled = false;
    if (next && !ctl.paused) { // checked right before the tick: a pause that landed while waiting wins
      const { wake, keys, vols = [] } = next;
      try {
        const r = await tick(anthropic, desk, wake);
        await ctl.beat(r.beat ?? undefined, true); // null = nothing decided: only a light beat
        handled = r.handled;
        if (handled) { ledger.markDone(keys); for (const a of vols) ledger.markVol(a); } // a dropped wake (budget, cap) leaves its moments pending: they come round again
      } catch (e) {
        // Keep the loop alive; exchange-side SL/TP protect positions meanwhile. The wake's scheduled moments stay pending too.
        const msg = `${(e as Error).name}: ${String((e as Error).message).slice(0, 200)}`;
        try { journal(`tick error: ${msg}`); } catch { /* unwritable state dir */ }
        console.error("tick error:", msg);
        await ctl.beat({ at: new Date().toISOString(), wake, stopReason: `error: ${msg}`.slice(0, TEXT_MAX.stopReason) }, true);
      }
    }
    if (next && !handled) for (const a of next.vols ?? []) volNext.set(a, Date.now() + VOL_RETRY_MS); // a volatility wake that no model saw (dropped, paused, failed) is read again soon
    if (ONCE) return;
    next = await waitForWake(anthropic, desk, await snapshot(desk));
  }
}

if (import.meta.main) await main();
