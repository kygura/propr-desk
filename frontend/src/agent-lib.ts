import { MAX_TICKS } from "../../backend/src/limits";
import type { AgentTick } from "../../backend/src/schema";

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
