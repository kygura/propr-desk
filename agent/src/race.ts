// The race for the prize zone: where we stand on the competition's realized-P&L leaderboard, how fast the prize line (rank 55) moves, and what pace we need.
// The standings come through the desk (it holds the Propr key). Nothing here throws out of `block`: any failure shows as "race: unavailable" (or the stale snapshot).
import type { Leaderboard, Standing } from "../../backend/src/propr.js";

export const COMP_START = Date.parse("2026-11-30T14:30:00Z");
export const COMP_END = Date.parse("2026-12-07T23:59:00Z");
export const COMP_END_TEXT = "2026-12-07T23:59Z";
export const PRIZE_RANK = 55;
export const TARGET_RANK = 1;
export const LINE_RANKS = [1, 3, 10, 20, PRIZE_RANK] as const;
/** The climb, lowest first: the prize line, then the higher tiers, then the target. */
export const CHECKPOINTS = [PRIZE_RANK, 10, 3, TARGET_RANK] as const;
export const REFRESH_MS = 60 * 60_000; // standings change by the minute upstream; hourly is enough to plan on
export const RETRY_MS = 5 * 60_000; // after a failed pull
const DAY = 86_400_000, HOUR = 3_600_000;
const KEEP_MS = 48 * HOUR; // the cutoff history ring
const PACE_WINDOW_MS = 24 * HOUR, MIN_PACE_SPAN_MS = 3 * HOUR; // the observed pace needs this much history, and looks back at most this far
export const RACE_EVERY_MS = 4 * HOUR, RACE_VALID_MS = HOUR; // race review wake: every 4h UTC (00, 04, ...), still due for an hour after its slot

export type FetchBoard = () => Promise<Leaderboard>;
/** Where we stand, from the cached board: the next checkpoint above us (null at #1) and the realized $ gap to its line (null when that line is not on the board). */
export interface RaceStanding { rank: number; realizedPnl: number; nextCheckpoint: number | null; gapToNext: number | null; hoursLeft: number }
/** The realized P&L at each cutoff rank, at one pull. */
export interface Sample { t: number; lines: Partial<Record<number, number>> }

export const linesOf = (rows: Standing[]): Sample["lines"] => Object.fromEntries(LINE_RANKS.flatMap((r) => { const row = rows.find((x) => x.rank === r); return row ? [[r, row.realizedPnl]] : []; }));

/** Dollars per day the line at `rank` rose over the last day of history (oldest to newest sample); null without PACE_MIN span. */
export function observedPace(history: Sample[], rank: number): number | null {
  const pts = history.filter((s) => s.lines[rank] !== undefined);
  const last = pts.at(-1);
  if (!last) return null;
  const first = pts.find((s) => last.t - s.t <= PACE_WINDOW_MS)!;
  return last.t - first.t >= MIN_PACE_SPAN_MS ? ((last.lines[rank]! - first.lines[rank]!) / (last.t - first.t)) * DAY : null;
}

/** The line's pace in $/day: observed from the history, else its value over the days elapsed since the start. `basis` says which. */
export function linePace(history: Sample[], rank: number, line: number, now: number): { perDay: number; basis: "observed" | "average" } | null {
  const obs = observedPace(history, rank);
  if (obs !== null) return { perDay: Math.max(0, obs), basis: "observed" };
  const elapsed = (now - COMP_START) / DAY;
  return elapsed > 0.05 ? { perDay: Math.max(0, line / elapsed), basis: "average" } : null;
}

/** Where the line will be at the end if it keeps its pace. */
export const projectLine = (line: number, perDay: number, now: number, end = COMP_END) => line + perDay * Math.max(0, (end - now) / DAY);

/** Realized $/day we need from now to reach `target` at the end; 0 when already past it, null when the time is up. */
export function requiredPerDay(ours: number, target: number, now: number, end = COMP_END): number | null {
  const days = (end - now) / DAY;
  return days > 0 ? Math.max(0, target - ours) / days : null;
}

const usd = (n: number) => {
  const a = Math.abs(n), s = n < 0 ? "-" : "+";
  return `${s}$${a >= 1e6 ? (a / 1e6).toFixed(2) + "M" : a >= 1e4 ? (a / 1e3).toFixed(1) + "K" : a >= 1e3 ? (a / 1e3).toFixed(2) + "K" : a.toFixed(0)}`;
};
const dur = (ms: number) => { const m = Math.max(0, Math.round(ms / 60_000)); return m >= 1440 ? `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h` : m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };
const hhmm = (t: number) => new Date(t).toISOString().slice(11, 16) + "Z";

export interface RaceIn { now: number; board: Leaderboard; fetchedAt: number; history: Sample[]; staleNote?: string }

/** The compact race block: time left, our rank, the cutoffs, the gap, the pace needed and what the leaders carry. */
export function renderRace({ now, board, fetchedAt, history, staleNote }: RaceIn): string {
  const lines = linesOf(board.rows), me = board.me, p55 = lines[PRIZE_RANK];
  const age = now - fetchedAt;
  const out = [`Race (Propr $1M Max Trading Tournament; ranked by REALIZED P&L, top ${PRIZE_RANK} win prizes; standings pulled ${hhmm(fetchedAt)}, ${dur(age)} old${staleNote ? `, ${staleNote}` : ""}):`];
  out.push(`Time left ${dur(COMP_END - now)} (ends ${COMP_END_TEXT}). Us: ${me ? `#${me.rank} of ${board.total}, realized ${usd(me.realizedPnl)}, unrealized ${usd(me.unrealizedPnl)}` : "not on the board yet"}.`);
  const pace55 = p55 === undefined ? null : linePace(history, PRIZE_RANK, p55, now);
  out.push(`Realized P&L by rank: ${LINE_RANKS.filter((r) => lines[r] !== undefined).map((r) => `#${r} ${usd(lines[r]!)}`).join(" | ")}${pace55 ? ` | #${PRIZE_RANK} line rising ~${usd(pace55.perDay)}/day (${pace55.basis === "observed" ? "last day" : "average since the start"})` : ""}.`);
  if (me) {
    const gap = (r: number) => (lines[r] === undefined ? null : `${usd(lines[r]! - me.realizedPnl)} to #${r}`);
    out.push(`Gap: ${CHECKPOINTS.map(gap).filter(Boolean).join(", ")}.`);
    const est = CHECKPOINTS.flatMap((r) => {
      const l = lines[r], pace = l === undefined ? null : linePace(history, r, l, now);
      if (l === undefined || !pace) return [];
      const need = requiredPerDay(me.realizedPnl, projectLine(l, pace.perDay, now), now);
      return [`#${r} ~${usd(projectLine(l, pace.perDay, now))} (we need ${need === null ? "n/a" : `~${usd(need)}/day`})`];
    });
    const el = (now - COMP_START) / DAY;
    if (est.length) out.push(`Straight-line estimate of each line at the end, if it keeps its pace: ${est.join(" | ")}${el > 0.05 ? `; we have averaged ${usd(me.realizedPnl / el)}/day so far` : ""}. Target: #${TARGET_RANK}.`);
  }
  const top = board.rows.filter((r) => r.rank <= 10);
  if (top.length) {
    const unreal = top.reduce((s, r) => s + r.unrealizedPnl, 0), lev = top.reduce((s, r) => s + (r.equity > 0 ? r.marginUsed / r.equity : 0), 0) / top.length;
    const big = top.filter((r) => r.marginUsed > 0 && r.equity > 0).sort((a, b) => Math.abs(b.unrealizedPnl) - Math.abs(a.unrealizedPnl)).slice(0, 3).map((r) => `${r.username} #${r.rank} ${usd(r.unrealizedPnl)} (margin ${Math.round((r.marginUsed / r.equity) * 100)}% of equity)`);
    out.push(`Top 10 carry ${usd(unreal)} unrealized (not yet banked, so their rank can still move); margin used averages ${Math.round(lev * 100)}% of equity.${big.length ? ` Largest open: ${big.join("; ")}.` : ""}`);
  }
  return out.join("\n");
}

/** Race review slots (UTC 00, 04, 08, ...) that are due: from the slot until RACE_VALID_MS after it, not before the start or after the end. Pure: the caller records the keys. */
export function dueRace(now: number, fired: ReadonlySet<string>): { key: string; reason: string }[] {
  const slot = Math.floor(now / RACE_EVERY_MS) * RACE_EVERY_MS, key = `race|${slot}`;
  if (now >= COMP_END || slot < COMP_START - RACE_EVERY_MS || now - slot >= RACE_VALID_MS || fired.has(key)) return [];
  return [{ key, reason: `race review: ${hhmm(slot)} standings check, re-plan against the leaders` }];
}

/** Standings cache + cutoff history. `fetchBoard` (the desk) and `now` are injectable for tests. */
export function createRace(fetchBoard: FetchBoard, now: () => number = Date.now) {
  let board: { at: number; data: Leaderboard } | null = null;
  let history: Sample[] = [];
  let failedAt = -Infinity, failure = "";

  /** Pull when the snapshot is older than REFRESH_MS (and the last failure older than RETRY_MS). Never throws. */
  let inflight: Promise<void> | null = null;
  const refresh = (): Promise<void> => (inflight ??= pull().finally(() => { inflight = null; }));
  async function pull(): Promise<void> {
    const t = now();
    if ((board && t - board.at < REFRESH_MS) || t - failedAt < RETRY_MS) return;
    try {
      const data = await fetchBoard();
      if (!data.rows.length) throw new Error("empty leaderboard");
      board = { at: t, data };
      history = [...history.filter((s) => t - s.t < KEEP_MS), { t, lines: linesOf(data.rows) }];
    } catch (e) {
      failedAt = t;
      failure = String((e as Error).message).slice(0, 80);
    }
  }

  return {
    /** Keep the history filling between escalations (the poll loop calls this; it is a no-op until an hour has passed). */
    sample: refresh,
    /** Our standing from the cached board, or null without a board or our row. Sync: it never pulls. */
    standing(): RaceStanding | null {
      const me = board?.data.me;
      if (!board || !me) return null;
      const next = CHECKPOINTS.find((r) => r < me.rank) ?? null, line = next === null ? undefined : linesOf(board.data.rows)[next];
      return { rank: me.rank, realizedPnl: me.realizedPnl, nextCheckpoint: next, gapToNext: line === undefined ? null : Math.max(0, line - me.realizedPnl), hoursLeft: Math.max(0, (COMP_END - now()) / HOUR) };
    },
    /** The race block, or "race: unavailable". Never throws. */
    async block(): Promise<string> {
      await refresh();
      const t = now();
      if (!board) return `race: unavailable (${failure || "no standings yet"})`;
      try {
        const stale = board.at < failedAt; // the last pull failed: this is the last good snapshot
        return renderRace({ now: t, board: board.data, fetchedAt: board.at, history, ...(stale && { staleNote: `last refresh failed: ${failure || "?"}` }) });
      } catch (e) {
        return `race: unavailable (${String((e as Error).message).slice(0, 80)})`;
      }
    },
  };
}
