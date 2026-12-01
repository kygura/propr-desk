import type { Mode } from "./budget.js";
import type { Trigger } from "./screen.js";
import { capReached, exemptFromCap, type GateResult } from "./soft.js";

export type Tier = "senior" | "manager";
export interface Decision {
  /** Who runs, or null for nobody. */
  tier: Tier | null;
  why: string;
  /** Set when a trigger wanted the LLM but the hourly cap said no. */
  dropped?: "cap";
  /** Nothing forced it: ask the screener (only in an ok budget with room under the cap). */
  needsScreen: boolean;
}

export interface DecideIn { triggers: Trigger[]; mode: Mode; escalationTimes: number[]; now: number; maxPerHour: number; gate: GateResult }

/**
 * Who runs for this wake-up. HARD triggers go to the senior, or to the manager when all of them say so (a cap hit drops them, except position open/close, events, sessions and a manual tick); soft ones that
 * the gate lets through go to the manager; otherwise the screener decides (never at 80% of the budget or more, never at the cap).
 */
export function decide(i: DecideIn): Decision {
  const hard = i.triggers.filter((t) => t.tier === "hard");
  const capHit = capReached(i.escalationTimes, i.now, i.maxPerHour);
  if (hard.length) {
    const why = hard.map((h) => h.reason).join("; ");
    return capHit && !exemptFromCap(hard) ? { tier: null, why, dropped: "cap", needsScreen: false } : { tier: hard.every((h) => h.to === "manager") ? "manager" : "senior", why, needsScreen: false };
  }
  if (i.gate.fire.length) return { tier: "manager", why: i.gate.fire.map((t) => t.reason).join("; "), needsScreen: false };
  return { tier: null, why: "", needsScreen: i.mode === "ok" && !capHit };
}
