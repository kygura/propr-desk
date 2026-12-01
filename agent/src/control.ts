import { hostname } from "node:os";
import type { AgentConfig, DeskClient, Heartbeat } from "../../client/src/index.js";
import { CONFIG_BOUNDS, DEFAULT_CONFIG } from "../../backend/src/schema.js";
import pkg from "../package.json" with { type: "json" };

export const BEAT_MS = 30_000; // heartbeats are throttled to this unless forced
export const host = () => process.env.AGENT_HOST ?? hostname();

const env = (k: string, d: number) => Number(process.env[k]) || d;
/** Env values are only the fallback until the first heartbeat reply; after that the desk's config rules. */
export const envConfig = (): AgentConfig => ({
  ...DEFAULT_CONFIG,
  tickSeconds: env("TICK_SECONDS", CONFIG_BOUNDS.tickSeconds[2]),
  movePct: env("MOVE_PCT", CONFIG_BOUNDS.movePct[2]),
  nearPct: env("NEAR_PCT", CONFIG_BOUNDS.nearPct[2]),
  minGapSeconds: env("MIN_GAP_SECONDS", CONFIG_BOUNDS.minGapSeconds[2]),
  pollSeconds: env("POLL_SECONDS", CONFIG_BOUNDS.pollSeconds[2]),
});

/** Opus 5.5 list prices per million tokens, plus $0.01 per web search. */
export function estimateCost(t: { in: number; out: number; cacheRead: number; cacheWrite?: number }, searches: number): number {
  return (t.in * 4 + t.out * 20 + t.cacheRead * 0.2 + (t.cacheWrite ?? 0) * 5) / 1e6 + searches * 0.01;
}

/** Live settings fed by heartbeat replies. Desk down = keep the last known config (exchange-side SL/TP still protect). */
export function createControl(desk: Pick<DeskClient, "agentHeartbeat">, envDry: boolean) {
  let cfg = envConfig();
  let seenTickNow: string | null = null; // null until the first config arrives, so an old click never fires on startup
  let lastBeat = 0;
  let pending: Partial<Heartbeat> | null = null; // a tick report the desk has not acknowledged yet

  return {
    get cfg() { return cfg; },
    /** DRY_RUN in the env forces dry regardless of the desk. */
    dry: () => envDry || cfg.dryRun,
    async beat(extra?: Partial<Heartbeat>, force = false): Promise<void> {
      if (!force && Date.now() - lastBeat < BEAT_MS) return;
      lastBeat = Date.now();
      const body = { at: new Date().toISOString(), host: host(), version: pkg.version, ...(extra ?? pending) } as Heartbeat;
      try {
        const { config } = await desk.agentHeartbeat(body);
        cfg = { ...cfg, ...config };
        pending = null;
        seenTickNow ??= cfg.tickNowAt ?? "";
      } catch (e) {
        if (extra?.wake) pending = extra; // resend with the next beat
        console.error("heartbeat failed, keeping last config:", (e as Error).message);
      }
    },
    /** True once per new "tick now" request. */
    manualWake(): boolean {
      if (seenTickNow === null || !cfg.tickNowAt || cfg.tickNowAt <= seenTickNow) return false;
      seenTickNow = cfg.tickNowAt;
      return true;
    },
  };
}
export type Control = ReturnType<typeof createControl>;
