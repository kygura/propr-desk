// Order rules as pure functions over numbers and candles. What POST /bracket enforces with them, exactly:
//   always: isolated margin, leverage within the market's maximum, stop inside the liquidation buffer, the market's notional cap (open + resting + new);
//   with manualEntryRules "strict" (the default) also: opening orders are limits resting >= minEntryOffsetPct from the mid, reward:risk >= minRR,
//   stop >= minStopAtr x the 4h ATR, and no limit within EXTREME_PCT of the last hour's extreme. POST /move-stop only ever tightens a stop.
// The agent's open_bracket enforces all of these, always, plus what needs its own state: level anchoring, the event blackout, the daily and re-entry limits, and the
// confidence score with its size cut. POST /bracket does NOT apply the confidence gate: a manual order carries no evidence to score.
import { closedOnly, type Candle } from "./candles.js";

type Side = "long" | "short";
export const EXTREME_PCT = 0.1; // a limit this close to the last hour's extreme in the trade direction is chasing
export const ATR_BARS = 14;
export const SWING_BARS = { "4h": 20, "1d": 10 } as const;

export interface EntryGuardCfg { minEntryOffsetPct: number; minStopAtr: number; minRR: number }

/** Opening orders must be limits that rest: a long below the mid, a short above it, at least `offsetPct` away. */
export function limitEntryError(side: Side, entry: number | undefined, mid: number, offsetPct: number): string | null {
  if (entry === undefined) return `opening orders must be limit orders: give an entry price ${offsetPct}% or more ${side === "long" ? "below" : "above"} the mid ${mid} (market stays for closing only)`;
  const off = ((side === "long" ? mid - entry : entry - mid) / mid) * 100;
  return off >= offsetPct - 1e-9
    ? null
    : `a ${side} limit at ${entry} is ${off <= 0 ? "marketable" : "only " + off.toFixed(3) + "% from the mid"} (${mid}): it must rest at least ${offsetPct}% ${side === "long" ? "below" : "above"} it`;
}

/** Average true range of the last ATR_BARS closed candles, or null with too few. */
export function atr(closed: Candle[], n = ATR_BARS): number | null {
  if (closed.length < n + 1) return null;
  const rows = closed.slice(-(n + 1));
  let sum = 0;
  for (let i = 1; i < rows.length; i++) sum += Math.max(rows[i]!.h - rows[i]!.l, Math.abs(rows[i]!.h - rows[i - 1]!.c), Math.abs(rows[i]!.l - rows[i - 1]!.c));
  return sum / n;
}

/** The stop must be at least `mult` x the 4h ATR away from the entry (a tighter one is noise-sized). */
export function atrStopError(entry: number, stop: number, atr4h: number | null, mult: number): string | null {
  if (atr4h === null) return "not enough 4h candles to size the stop";
  const dist = Math.abs(entry - stop), floor = mult * atr4h;
  return dist >= floor - 1e-9 ? null : `stop is ${dist.toFixed(2)} (${((dist / entry) * 100).toFixed(2)}%) from the entry, below ${mult} x the 4h ATR14 ${atr4h.toFixed(2)} = ${floor.toFixed(2)}: use a wider stop`;
}

/** Reward to risk of the bracket, at least `minRR`. */
export function rrError(entry: number, stop: number, tp: number, minRR: number): string | null {
  const risk = Math.abs(entry - stop), reward = Math.abs(tp - entry);
  if (!(risk > 0)) return "stop equals the entry";
  const rr = reward / risk;
  return rr >= minRR - 1e-9 ? null : `reward:risk is ${rr.toFixed(2)} (TP ${reward.toFixed(2)} vs stop ${risk.toFixed(2)}), below the minimum ${minRR}`;
}

/** A limit within EXTREME_PCT of the last hour's high (long) or low (short) buys the top / sells the bottom. `last60` are the candles of the last 60 minutes. */
export function extremeError(side: Side, entry: number, last60: Candle[]): string | null {
  if (!last60.length) return "no candles for the last hour";
  const hi = Math.max(...last60.map((k) => k.h)), lo = Math.min(...last60.map((k) => k.l));
  if (side === "long" && entry >= hi * (1 - EXTREME_PCT / 100)) return `long limit ${entry} is within ${EXTREME_PCT}% of the last hour's high ${hi}: place it at a pullback`;
  if (side === "short" && entry <= lo * (1 + EXTREME_PCT / 100)) return `short limit ${entry} is within ${EXTREME_PCT}% of the last hour's low ${lo}: place it at a bounce`;
  return null;
}

/** Swing highs and lows (a pivot beats the bar on each side) of the closed candles in the window, plus the window's own high and low. */
export function swingLevels(closed: Candle[], bars: number): number[] {
  const w = closed.slice(-bars);
  if (!w.length) return [];
  const out = [Math.max(...w.map((k) => k.h)), Math.min(...w.map((k) => k.l))];
  for (let i = 1; i < w.length - 1; i++) {
    if (w[i]!.h > w[i - 1]!.h && w[i]!.h > w[i + 1]!.h) out.push(w[i]!.h);
    if (w[i]!.l < w[i - 1]!.l && w[i]!.l < w[i + 1]!.l) out.push(w[i]!.l);
  }
  return out;
}

const near = (a: number, b: number, tolPct: number) => Math.abs(a - b) <= (b * tolPct) / 100;
const NUM = /(?<![A-Za-z\d.])(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?![A-Za-z%\d]|\.\d)/g; // not part of a name (SP500) or a percentage (78.6%)

/** Prices in the THESIS Levels section: table rows and the lines under a "Levels" heading. */
export function thesisPrices(thesis: string): number[] {
  const out: number[] = [];
  let inLevels = false;
  for (const line of thesis.split("\n")) {
    if (/^#+\s/.test(line)) inLevels = /levels/i.test(line);
    if (!inLevels && !line.trim().startsWith("|")) continue;
    for (const m of line.matchAll(NUM)) {
      const v = Number(m[0].replace(/,/g, ""));
      if (v >= 10) out.push(v);
    }
  }
  return out;
}

export type LevelSource = "thesis" | "4h" | "1d" | "event";
export interface LevelIn { entry: number; level: number; source: LevelSource; tolerancePct: number; thesis: number[]; swings4h: number[]; swings1d: number[] }

/** The entry must sit at the declared level (within tolerance), and the level must be a real one: in the thesis table, a recent 4h / daily swing, or an event level. */
export function levelError(i: LevelIn): string | null {
  if (!near(i.entry, i.level, i.tolerancePct)) return `entry ${i.entry} is not within ${i.tolerancePct}% of the level ${i.level}: place the limit at the level`;
  const pool = i.source === "thesis" ? i.thesis : i.source === "4h" ? i.swings4h : i.source === "1d" ? i.swings1d : null;
  if (pool === null) return null;
  const what = i.source === "thesis" ? "a price in the THESIS Levels table" : `a swing high or low of the last ${SWING_BARS[i.source as "4h" | "1d"]} closed ${i.source} candles`;
  return pool.some((p) => near(i.level, p, i.tolerancePct)) ? null : `level ${i.level} is not ${what} (within ${i.tolerancePct}%)`;
}

/** Everything the server and the agent both enforce on a new bracket, from fetched candles. */
export function entryGuardError(a: {
  side: Side; entry: number | undefined; mid: number; stop: number; tp: number; cfg: EntryGuardCfg; now: number;
  candles5m: Candle[]; candles4h: Candle[];
}): string | null {
  const lim = limitEntryError(a.side, a.entry, a.mid, a.cfg.minEntryOffsetPct);
  if (lim) return lim;
  const entry = a.entry!;
  return rrError(entry, a.stop, a.tp, a.cfg.minRR)
    ?? atrStopError(entry, a.stop, atr(closedOnly(a.candles4h, "4h", a.now)), a.cfg.minStopAtr)
    ?? extremeError(a.side, entry, a.candles5m.filter((k) => k.t >= a.now - 3_600_000));
}

/** Stops only tighten: a new stop looser than the one already protecting the position (a long's below it, a short's above it) is refused. */
export function looserStopError(side: Side, next: number, current: number | null): string | null {
  if (current === null) return null;
  const looser = side === "long" ? next < current : next > current;
  return looser ? `a ${side} stop only moves toward the price: ${next} is looser than the current stop ${current}` : null;
}

/** The stop that protects a position now: the highest of a long's stops, the lowest of a short's. Null with none. */
export function tightestStop(side: Side, triggers: number[]): number | null {
  const t = triggers.filter((n) => n > 0);
  return t.length ? (side === "long" ? Math.max(...t) : Math.min(...t)) : null;
}

// --- Confidence score inputs ------------------------------------------------------------------------------------------------------------------------

export const EMA_BARS = 20;

/** The EMA of the closes (seeded with the simple average of the first `n`); null with fewer than `n` candles. */
export function ema(closed: Candle[], n = EMA_BARS): number | null {
  if (closed.length < n) return null;
  const k = 2 / (n + 1);
  let e = closed.slice(0, n).reduce((s, c) => s + c.c, 0) / n;
  for (const c of closed.slice(n)) e = c.c * k + e * (1 - k);
  return e;
}

/** The higher timeframes agree with the side: the last close is above its EMA20 on both 4h and 1d for a long, below on both for a short. */
export function htfAgrees(side: Side, closed4h: Candle[], closed1d: Candle[]): { ok: boolean; why: string } {
  const one = (name: string, rows: Candle[]) => {
    const e = ema(rows), last = rows.at(-1)?.c;
    if (e === null || last === undefined) return { ok: false, why: `${name}: fewer than ${EMA_BARS} closed candles` };
    const ok = side === "long" ? last > e : last < e;
    return { ok, why: `${name} close ${last.toFixed(2)} ${last > e ? "above" : "below"} EMA${EMA_BARS} ${e.toFixed(2)}` };
  };
  const a = one("4h", closed4h), b = one("1d", closed1d);
  return { ok: a.ok && b.ok, why: `${a.why}; ${b.why}` };
}

/** How many candles of the window touched `level`: their high or low within `tolPct` of it. */
export function levelTouches(closed: Candle[], bars: number, level: number, tolPct: number): number {
  const tol = (level * tolPct) / 100;
  return closed.slice(-bars).filter((k) => Math.abs(k.h - level) <= tol || Math.abs(k.l - level) <= tol).length;
}
