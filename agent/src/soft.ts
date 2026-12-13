import type { Trigger } from "./screen.js";

const MIN = 60_000;
/** Soft keys that skip the persistence rule (still subject to the cooldown): the quiet-hours backstop is already a long wait by definition. */
const NO_PERSIST = new Set(["quiet"]);

export interface GateCfg { softPersist: number; softCooldownMin: number }
export interface GateResult {
  /** Soft triggers that fire now (at most once per key per cooldown). */
  fire: Trigger[];
  /** Active soft triggers that are still debouncing, as "reason (n/N wakes)": facts for the screener. */
  waiting: string[];
}

/**
 * Debounce for soft triggers (in memory: a restart costs at most one extra escalation). Call once per wake with that wake's soft triggers.
 * A key fires when it has been active for `softPersist` consecutive wakes, or when two or more distinct keys are active at once; after
 * firing it stays quiet for `softCooldownMin`. A key that disappears loses its count, and a changed key (a moved stop) starts from zero.
 * With `allow` false (budget at 80%+, or the hourly cap hit) nothing fires and no cooldown is spent.
 */
export function createSoftGate() {
  const seen = new Map<string, number>(); // key -> consecutive wakes active
  const firedAt = new Map<string, number>(); // key -> last time it fired
  return {
    evaluate(soft: Trigger[], now: number, cfg: GateCfg, allow = true): GateResult {
      const active = new Map(soft.map((t) => [t.key, t]));
      for (const k of [...seen.keys()]) if (!active.has(k)) seen.delete(k);
      for (const k of active.keys()) seen.set(k, (seen.get(k) ?? 0) + 1);
      const several = active.size >= 2;
      const fire: Trigger[] = [], waiting: string[] = [];
      for (const [k, t] of active) {
        const n = seen.get(k)!;
        const ripe = several || n >= cfg.softPersist || NO_PERSIST.has(k);
        const cooled = now - (firedAt.get(k) ?? -Infinity) >= cfg.softCooldownMin * MIN;
        if (allow && ripe && cooled) fire.push(t);
        else waiting.push(`${t.reason} (${!ripe ? `${n}/${cfg.softPersist} wakes` : !cooled ? "cooling down" : "held back: budget or hourly cap"})`);
      }
      for (const t of fire) firedAt.set(t.key, now);
      return { fire, waiting };
    },
  };
}

/** Escalation times in the last hour. */
export function escalationsLastHour(times: number[], now: number): number {
  return times.filter((t) => now - t < 60 * MIN).length;
}
/** The hourly cap binds everything except a position that opened or closed (the account state changed), a scheduled event or session moment, a manual tick, and an approach to a level with an order or stop. */
export const exemptFromCap = (triggers: Pick<Trigger, "kind" | "capExempt">[]) => triggers.some((t) => t.kind === "fill-open-close" || t.kind === "event" || t.kind === "session" || t.kind === "manual" || t.kind === "upkeep" || t.kind === "missed" || t.kind === "chase" || (t.kind === "approach" && !!t.capExempt)); // an approach to a level with an order or stop on it is announced once, so it must not be dropped
export function capReached(times: number[], now: number, max: number): boolean {
  return escalationsLastHour(times, now) >= max;
}
