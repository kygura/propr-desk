import { MAX_TICKS } from "../../backend/src/limits";
import type { AgentTick, AgentView } from "../../backend/src/schema";

/** "12s", "5m", "2h 3m" since an ISO time ("-" when unknown). */
export function ago(iso: string | undefined, now = Date.now()): string {
  const s = iso ? Math.max(0, Math.round((now - Date.parse(iso)) / 1000)) : NaN;
  if (!Number.isFinite(s)) return "-";
  return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
}

/** Spend of the ticks that happened on today's UTC date. `partial` = the kept history is all today, so the real total may be higher. */
export function todayCost(ticks: AgentTick[], now = Date.now()): { usd: number; partial: boolean } {
  const day = new Date(now).toISOString().slice(0, 10);
  const mine = ticks.filter((t) => t.at.startsWith(day));
  return { usd: mine.reduce((sum, t) => sum + (t.costUsd ?? 0), 0), partial: ticks.length >= MAX_TICKS && mine.length === ticks.length };
}

export type Health = { state: "never" | "stale" | "degraded" | "live"; why: string };
/** Is the agent beating, and is it ticking? Degraded = beating, but the last tick errored or none finished for 3x the longest tick interval (paused is not degraded). */
export function health(v: AgentView, now = Date.now()): Health {
  const { status, config, stale } = v;
  if (!status) return { state: "never", why: "never reported" };
  if (stale) return { state: "stale", why: "no heartbeat for over 5 minutes" };
  if (status.degraded) return { state: "degraded", why: status.degraded };
  const last = status.lastTick;
  if (!config.paused && last) {
    if (last.stopReason?.startsWith("error")) return { state: "degraded", why: `last tick failed: ${last.stopReason}` };
    if (now - Date.parse(last.at) > 3 * Math.max(config.activeTickSeconds, config.quietTickSeconds) * 1000) return { state: "degraded", why: `no tick finished for ${ago(last.at, now)}` };
  }
  return { state: "live", why: "" };
}
