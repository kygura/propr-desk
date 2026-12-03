import type { Factor } from "./confidence.js";
import type { Outcome } from "./entries.js";
import { PRIZE_RANK, type RaceStanding } from "./race.js";

/** One rung of the risk ladder: the band of risk (entry to stop, % of equity) an entry is sized into. */
export interface Band { min: number; max: number }
export interface RungIn {
  score: number;
  factors: Record<Factor, { ok: boolean }>;
  outcomes: Pick<Outcome, "pnl">[]; // closed positions, NEWEST FIRST; a win is pnl > 0
  standing: RaceStanding | null;
  equity: number; // what "the next checkpoint is within one trade" is measured against
  asset?: string; // the entry's asset: the two index markets get a step
}

const INDEX_ASSETS = new Set(["xyz:SP500", "xyz:XYZ100"]);
const BASE = (score: number) => (score <= 2 ? 1 : score === 3 ? 2 : score === 4 ? 3 : 4);

/**
 * The rung (1 to 5) of the risk ladder for an entry, and each step that led to it. Base from the confidence score, then: +1 when both the catalyst and 3R points hold,
 * +1 per win in a row (max +2, only at score 3+ with the catalyst or 3R point), +1 for an index entry (S&P 500, Nasdaq 100), +1 when behind the prize line in the last
 * 48h, -1 inside the prize zone in the last 24h (unless the next checkpoint is within a quarter of equity). Clamped to 1..5.
 */
export function pickRung({ score, factors, outcomes: all, standing, equity, asset }: RungIn): { rung: number; steps: string[] } {
  const outcomes = all.filter((o) => Math.abs(o.pnl) >= 0.001 * equity); // a close within 0.1% of equity (a breakeven stop-out) is neither a win nor a loss
  let rung = BASE(score);
  const steps = [`base ${score}/5 -> R${rung}`];
  const add = (n: number, why: string) => { rung += n; steps.push(`${n > 0 ? "+" : "-"}${Math.abs(n)} ${why}`); };
  if (factors.catalyst.ok && factors.rr.ok) add(1, "catalyst and 3R");
  const wins = outcomes.findIndex((o) => !(o.pnl > 0)), streak = wins === -1 ? outcomes.length : wins;
  if (streak > 0 && score >= 3 && (factors.catalyst.ok || factors.rr.ok)) add(Math.min(2, streak), `win streak ${streak}`);
  if (asset && INDEX_ASSETS.has(asset)) add(1, "index focus");
  if (standing) {
    if (standing.rank > PRIZE_RANK && standing.hoursLeft < 48) add(1, `behind the prize line (#${standing.rank}) with ${Math.round(standing.hoursLeft)}h left`);
    else if (standing.rank <= PRIZE_RANK && standing.hoursLeft < 24 && !(standing.gapToNext !== null && standing.gapToNext <= 0.25 * equity)) add(-1, `protect the prize zone (#${standing.rank}) with ${Math.round(standing.hoursLeft)}h left`);
  }
  const clamped = Math.min(5, Math.max(1, rung));
  if (clamped !== rung) steps.push(`clamped to R${clamped}`);
  return { rung: clamped, steps };
}
