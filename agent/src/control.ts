import { readState, stateIssues, writeAtomic } from "./atomic.js";
import { hostname } from "node:os";
import { z } from "zod";
import { CONFIG_BOUNDS, TEXT_MAX } from "../../backend/src/limits.js";
import { agentConfigSchema, DEFAULT_CONFIG, type BudgetInfo, type EntryRecord } from "../../backend/src/schema.js";
import type { AgentConfig, DeskClient, Heartbeat } from "../../client/src/index.js";
import pkg from "../package.json" with { type: "json" };

export const BEAT_MS = 30_000; // heartbeats are throttled to this unless forced
export const host = () => process.env.AGENT_HOST ?? hostname();

const ENV_KEYS = { tickSeconds: "TICK_SECONDS", movePct: "MOVE_PCT", nearPct: "NEAR_PCT", minGapSeconds: "MIN_GAP_SECONDS", pollSeconds: "POLL_SECONDS" } as const;
/** Env values are only the fallback until the first heartbeat reply; after that the desk's config rules. */
export const envConfig = (): AgentConfig => ({
  ...DEFAULT_CONFIG,
  ...Object.fromEntries(Object.entries(ENV_KEYS).map(([k, env]) => [k, Number(process.env[env]) || DEFAULT_CONFIG[k as keyof typeof ENV_KEYS]])),
});

// A desk or a saved config from before these settings existed lacks them: take the defaults instead of rejecting the whole config.
const shape = agentConfigSchema.shape;
const wireConfig = agentConfigSchema.extend({
  targetLeverage: shape.targetLeverage.default(CONFIG_BOUNDS.targetLeverage.def),
  newsEveryMinutes: shape.newsEveryMinutes.default(CONFIG_BOUNDS.newsEveryMinutes.def),
  staleSetupHours: shape.staleSetupHours.default(CONFIG_BOUNDS.staleSetupHours.def),
  maxEntryDistancePct: shape.maxEntryDistancePct.default(CONFIG_BOUNDS.maxEntryDistancePct.def),
  aggressiveness: shape.aggressiveness.default(DEFAULT_CONFIG.aggressiveness),
  dailyBudgetUsd: shape.dailyBudgetUsd.default(CONFIG_BOUNDS.dailyBudgetUsd.def),
  maxQuietHours: shape.maxQuietHours.default(CONFIG_BOUNDS.maxQuietHours.def),
  deciderModel: shape.deciderModel.default(DEFAULT_CONFIG.deciderModel),
  deciderEffort: shape.deciderEffort.default(DEFAULT_CONFIG.deciderEffort),
  managerModel: shape.managerModel.default(DEFAULT_CONFIG.managerModel),
  softPersist: shape.softPersist.default(CONFIG_BOUNDS.softPersist.def),
  softCooldownMin: shape.softCooldownMin.default(CONFIG_BOUNDS.softCooldownMin.def),
  maxEscalationsPerHour: shape.maxEscalationsPerHour.default(CONFIG_BOUNDS.maxEscalationsPerHour.def),
  minEntryOffsetPct: shape.minEntryOffsetPct.default(CONFIG_BOUNDS.minEntryOffsetPct.def),
  levelTolerancePct: shape.levelTolerancePct.default(CONFIG_BOUNDS.levelTolerancePct.def),
  minStopAtr: shape.minStopAtr.default(CONFIG_BOUNDS.minStopAtr.def),
  minRR: shape.minRR.default(CONFIG_BOUNDS.minRR.def),
  maxNewEntriesPerDay: shape.maxNewEntriesPerDay.default(CONFIG_BOUNDS.maxNewEntriesPerDay.def),
  reentryCooldownMin: shape.reentryCooldownMin.default(CONFIG_BOUNDS.reentryCooldownMin.def),
  manualEntryRules: shape.manualEntryRules.default(DEFAULT_CONFIG.manualEntryRules),
  minConfidence: shape.minConfidence.default(CONFIG_BOUNDS.minConfidence.def),
  catalystHorizonH: shape.catalystHorizonH.default(CONFIG_BOUNDS.catalystHorizonH.def),
  confidenceSize: shape.confidenceSize.default({ ...DEFAULT_CONFIG.confidenceSize }),
  riskLadder: shape.riskLadder.default(DEFAULT_CONFIG.riskLadder.map((r) => ({ ...r }))),
  moveAtr: shape.moveAtr.default(CONFIG_BOUNDS.moveAtr.def),
  approachAtr: shape.approachAtr.default(CONFIG_BOUNDS.approachAtr.def),
  activeTickSeconds: shape.activeTickSeconds.default(CONFIG_BOUNDS.activeTickSeconds.def),
  quietTickSeconds: shape.quietTickSeconds.default(CONFIG_BOUNDS.quietTickSeconds.def),
  quietEntries: shape.quietEntries.default(DEFAULT_CONFIG.quietEntries),
  maxIdleMin: shape.maxIdleMin.default(CONFIG_BOUNDS.maxIdleMin.def),
  chaseMaxSlipPct: shape.chaseMaxSlipPct.default(CONFIG_BOUNDS.chaseMaxSlipPct.def),
  chaseMaxPct: shape.chaseMaxPct.default(CONFIG_BOUNDS.chaseMaxPct.def),
  chaseMaxMin: shape.chaseMaxMin.default(CONFIG_BOUNDS.chaseMaxMin.def),
  volExpansionAtr: shape.volExpansionAtr.default(CONFIG_BOUNDS.volExpansionAtr.def),
  volCooldownMin: shape.volCooldownMin.default(CONFIG_BOUNDS.volCooldownMin.def),
  volReview: shape.volReview.default(DEFAULT_CONFIG.volReview),
});
const replySchema = z.object({ config: wireConfig, conflict: z.boolean().optional() });

/** Clip every text field to the desk's TEXT_MAX: one over-long field (a wake reason is built from live data) makes the desk reject the whole heartbeat. The journal tail keeps its newest end. */
export function clipHeartbeat<T extends Partial<Heartbeat>>(b: T): T {
  const out: any = { ...b };
  for (const [k, max] of Object.entries(TEXT_MAX) as [keyof typeof TEXT_MAX, number][]) {
    const v = out[k];
    if (typeof v !== "string" || v.length <= max) continue;
    out[k] = k === "journalTail" ? v.slice(-max) : `${v.slice(0, max - 1)}…`;
  }
  return out;
}

/** The desk refused the report itself (validation 400, too large 413): resending it unchanged can only fail again. */
const rejected = (e: unknown) => { const s = (e as { status?: unknown })?.status; return s === 400 || s === 413; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ControlOptions {
  /** Last config the desk sent is kept here, so a restart with the desk down still knows the operator's settings. */
  stateFile?: string;
  /** No desk at all (--once): env config, no heartbeats, so a debug run cannot disturb the live agent's status. */
  offline?: boolean;
  journal?: (line: string) => void;
  /** Today's LLM spend, sent with every heartbeat so the desk can show it (and "budget: exhausted"). */
  budget?: () => BudgetInfo;
  /** The next scheduled catalysts, sent with every heartbeat for display. */
  events?: () => { at: string; name: string; markets: string }[];
  /** The next session windows (US open, London open ...), same shape. */
  sessions?: () => { at: string; name: string; markets: string }[];
  /** Activity regime per asset group, one short line. */
  regime?: () => string;
  /** The last entries placed (score and factors), for the Agent tab. */
  recentEntries?: () => EntryRecord[];
  startTries?: number; // first-heartbeat attempts at startup (default 12 x 5s, about a minute)
  retryMs?: number;
}

/** Live settings fed by heartbeat replies. Desk down = keep the last known config (exchange-side SL/TP still protect). */
export function createControl(desk: Pick<DeskClient, "agentHeartbeat">, envDry: boolean, opts: ControlOptions = {}) {
  let cfg = envConfig();
  let localPause = false; // set on a two-agent conflict; sticky until restart
  let seenTickNow: string | null = null; // null until the first config arrives, so an old click never fires on startup
  let lastBeat = 0;
  let pending: Partial<Heartbeat> | null = null; // a tick report the desk has not acknowledged yet
  let saved = "";
  let queue: Promise<unknown> = Promise.resolve(); // heartbeats go out one at a time, so replies apply in order
  let waiting = 0;
  const log = (line: string) => { try { opts.journal?.(line); } catch { /* an unwritable state dir must not stop the agent */ } };

  function persist() {
    const json = JSON.stringify(cfg);
    if (!opts.stateFile || json === saved) return;
    try { writeAtomic(opts.stateFile, json); saved = json; } catch (e) { console.error("could not save config:", (e as Error).message); }
  }

  async function send(extra?: Partial<Heartbeat>): Promise<boolean> {
    lastBeat = Date.now();
    const body = { at: new Date().toISOString(), host: host(), version: pkg.version, ...(opts.budget && { budget: opts.budget() }), ...(opts.events && { events: opts.events() }), ...(opts.sessions && { sessions: opts.sessions() }), ...(opts.regime && { regime: opts.regime() }), ...(opts.recentEntries && { recentEntries: opts.recentEntries() }), ...(stateIssues() && { degraded: stateIssues() }), ...(extra ?? pending) } as Heartbeat;
    const clipped = clipHeartbeat(body);
    try {
      const reply = replySchema.safeParse(await desk.agentHeartbeat(clipped));
      if (!reply.success) throw new Error("unexpected heartbeat reply");
      cfg = reply.data.config;
      persist();
      pending = null;
      seenTickNow ??= cfg.tickNowAt ?? "";
      if (reply.data.conflict && !localPause) {
        localPause = true;
        console.error("another host is beating: pausing this agent");
        log("PAUSED: another agent host is beating at the same time. Stop one of them, then restart this agent to resume.");
      }
      return true;
    } catch (e) {
      if (rejected(e)) {
        // Keep beating: drop the report the desk refused instead of resending it with every beat (which kept the agent stale and deaf to pause).
        if (extra?.wake || pending) log(`desk refused a tick report (${(e as Error).message}): dropped so heartbeats resume`);
        pending = null;
      } else if (extra?.wake) pending = extra; // network / desk down: resend with the next beat
      console.error("heartbeat failed, keeping last config:", (e as Error).message);
      return false;
    }
  }

  /** Send a heartbeat; true when the desk answered. Never throws. */
  function beat(extra?: Partial<Heartbeat>, force = false): Promise<boolean> {
    if (opts.offline || (!force && (waiting > 0 || Date.now() - lastBeat < BEAT_MS))) return Promise.resolve(false);
    waiting++;
    const p = queue.then(() => send(extra)).finally(() => waiting--);
    queue = p;
    return p;
  }

  function loadSaved(): AgentConfig | null {
    return readState(opts.stateFile!, (raw) => { const p = wireConfig.safeParse(raw); return p.success ? p.data : null; }).value;
  }

  /** First config before the first tick. Desk down: the saved config, else paused (never trade on guessed settings). */
  async function start(): Promise<"desk" | "saved" | "paused" | "offline"> {
    if (opts.offline) return "offline";
    for (let i = 0; i < (opts.startTries ?? 12); i++) {
      if (i) await sleep(opts.retryMs ?? 5000);
      if (await beat({}, true)) return "desk";
    }
    const last = opts.stateFile ? loadSaved() : null;
    seenTickNow ??= last?.tickNowAt ?? "";
    if (last) {
      cfg = last;
      log("desk unreachable at startup: using the last saved config");
      return "saved";
    }
    cfg = { ...cfg, paused: true };
    log("desk unreachable at startup and no saved config: starting PAUSED");
    return "paused";
  }

  return {
    get cfg() { return cfg; },
    /** Paused by the desk, or by this agent itself after a two-agent conflict. */
    get paused() { return cfg.paused || localPause; },
    /** DRY_RUN in the env forces dry regardless of the desk. */
    dry: () => envDry || cfg.dryRun,
    start,
    beat,
    /** True once per new "tick now" request. A request seen while paused is dropped, so resuming never fires a stale one. */
    manualWake(): boolean {
      const t = cfg.tickNowAt;
      if (seenTickNow === null || !t || t <= seenTickNow) return false;
      seenTickNow = t;
      return !(cfg.paused || localPause);
    },
  };
}
export type Control = ReturnType<typeof createControl>;
