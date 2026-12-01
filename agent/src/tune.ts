import { z } from "zod";

/** The ONLY settings the agent may change itself, with hard bounds (tighter than the desk's). Risk, entry, budget, leverage and model settings are never here. */
export const TUNE_BOUNDS = {
  moveAtr: { min: 0.5, max: 3, int: false },
  approachAtr: { min: 0.2, max: 1.5, int: false },
  nearPct: { min: 0.05, max: 0.5, int: false },
  activeTickSeconds: { min: 300, max: 3600, int: true },
  quietTickSeconds: { min: 1800, max: 14400, int: true },
  softPersist: { min: 1, max: 6, int: true },
  softCooldownMin: { min: 30, max: 360, int: true },
  maxIdleMin: { min: 30, max: 180, int: true },
} as const;
export type TuneKey = keyof typeof TUNE_BOUNDS;
export const TUNE_KEYS = Object.keys(TUNE_BOUNDS) as TuneKey[];
export type TuneCfg = Record<TuneKey, number>;
export const TUNES_PER_DAY = 2;

const num = (k: TuneKey) => { const b = TUNE_BOUNDS[k], n = z.number().min(b.min).max(b.max); return (b.int ? n.int() : n).optional(); };
export const tuneSchema = z.object({ ...Object.fromEntries(TUNE_KEYS.map((k) => [k, num(k)])) as Record<TuneKey, ReturnType<typeof num>>, reason: z.string().min(1).max(300) });

/**
 * Validate a tune request: only whitelisted fields, each inside its bounds and actually changed, a reason, at most TUNES_PER_DAY a UTC day, and only while a market is active.
 * Returns the patch for the desk config and the journal line (old -> new, reason). Throws with a message the model can act on.
 */
export function planTune(input: unknown, cfg: TuneCfg, o: { usedToday: number; anyActive: boolean }): { patch: Partial<TuneCfg>; line: string } {
  if (o.usedToday >= TUNES_PER_DAY) throw new Error(`already tuned ${o.usedToday} times today (max ${TUNES_PER_DAY} per UTC day)`);
  if (!o.anyActive) throw new Error("wake settings can only be tuned while at least one market is in an active regime (a session window or event)");
  const bad = Object.keys((input ?? {}) as object).filter((k) => k !== "reason" && !(k in TUNE_BOUNDS));
  if (bad.length) throw new Error(`cannot tune ${bad.join(", ")}: only ${TUNE_KEYS.join(", ")} may be changed`);
  const p = tuneSchema.safeParse(input);
  if (!p.success) throw new Error(p.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));
  const { reason, ...want } = p.data;
  const patch: Partial<TuneCfg> = {};
  for (const k of TUNE_KEYS) if (want[k] !== undefined && want[k] !== cfg[k]) patch[k] = want[k];
  const keys = Object.keys(patch) as TuneKey[];
  if (!keys.length) throw new Error("no change: give at least one setting with a new value");
  return { patch, line: `${keys.map((k) => `${k} ${cfg[k]} -> ${patch[k]}`).join(", ")} (${reason})` };
}

/**
 * Save a tune through the desk's config endpoint. If the call errors or times out, read the config back: a patch that did land counts as done (its slot stays used).
 */
export async function applyTune(desk: { agentConfig: (p: Partial<TuneCfg>) => Promise<unknown>; agent: () => Promise<{ config: object }> }, patch: Partial<TuneCfg>): Promise<void> {
  try {
    await desk.agentConfig(patch);
  } catch (e) {
    const landed = await desk.agent().then((v) => Object.entries(patch).every(([k, x]) => (v.config as Record<string, unknown>)[k] === x), () => false);
    if (!landed) throw e;
  }
}
