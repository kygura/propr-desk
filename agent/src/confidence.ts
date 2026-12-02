import { ASSETS, type AssetId } from "../../backend/src/assets.js";
import { closedOnly, type Candle } from "../../backend/src/candles.js";
import { htfAgrees, levelTouches, SWING_BARS, thesisPrices } from "../../backend/src/guards.js";
import { HORIZON_H, type EventRec } from "./events.js";
import { occurrences } from "./sessions.js";

export const FACTORS = ["level", "catalyst", "htf", "narrative", "rr"] as const;
export type Factor = (typeof FACTORS)[number];
export const RR_FACTOR = 3; // reward:risk that earns its point
export const MIN_TOUCHES = 2; // a swing level counts once price has touched it this often
const HOUR = 3_600_000;

/** What the model says for each factor (a short piece of evidence, "" = claims it absent). Only the narrative quote is used by the code; the rest is for the record. */
export type Claims = Record<Factor, string>;
export interface FactorResult { ok: boolean; why: string }
export interface Confidence { score: number; factors: Record<Factor, FactorResult>; claims: Claims }

export interface ScoreIn {
  asset: AssetId; side: "long" | "short"; now: number;
  entry: number; stop: number; tp: number; level: number; tolerancePct: number; horizonH: number;
  claims: Claims;
  thesisText: string; closed4h: Candle[]; closed1d: Candle[];
  events: EventRec[]; digest: string | null;
}

export const MIN_QUOTE_CHARS = 25; // of the quote's body, without the "NARRATIVE:" label
const squash = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * The NARRATIVE line of the digest that the quote matches, or null. The "NARRATIVE:" label does not count toward the quote: what is left (the body) must be at least
 * MIN_QUOTE_CHARS and appear in the line, ignoring case and spacing, and the line's group (indices, gold, oil) must be the asset's.
 */
export function narrativeQuote(digest: string | null, quote: string, asset?: AssetId): string | null {
  const body = squash(quote.replace(/^\s*narrative:\s*/i, ""));
  if (body.length < MIN_QUOTE_CHARS || !digest) return null;
  return digest.split("\n").find((l) => {
    const m = l.trim().match(/^NARRATIVE:\s*([a-z]+)\s+-/i);
    return m && squash(l.trim().replace(/^narrative:\s*/i, "")).includes(body) && (!asset || m[1]!.toLowerCase() === ASSETS[asset].group);
  }) ?? null;
}

/**
 * The confidence score, 0 to 5, one point per factor, computed in code from candles, the thesis, the ledger and the session table. Only the narrative depends
 * on the model: it must quote a current NARRATIVE line verbatim.
 */
export function scoreEntry(i: ScoreIn): Confidence {
  const level = (() => {
    if (thesisPrices(i.thesisText).some((p) => Math.abs(p - i.level) <= (i.level * i.tolerancePct) / 100)) return { ok: true, why: `${i.level} is in the THESIS Levels table` };
    const t4 = levelTouches(i.closed4h, SWING_BARS["4h"], i.level, i.tolerancePct), t1 = levelTouches(i.closed1d, SWING_BARS["1d"], i.level, i.tolerancePct);
    if (t4 >= MIN_TOUCHES) return { ok: true, why: `${i.level} touched ${t4}x in the last ${SWING_BARS["4h"]} 4h candles` };
    if (t1 >= MIN_TOUCHES) return { ok: true, why: `${i.level} touched ${t1}x in the last ${SWING_BARS["1d"]} daily candles` };
    return { ok: false, why: `${i.level} is not in the THESIS table and was touched ${t4}x (4h) / ${t1}x (1d), under ${MIN_TOUCHES}` };
  })();
  const horizonEnd = i.now + Math.min(i.horizonH, HORIZON_H) * HOUR;
  const group = ASSETS[i.asset].group;
  const ev = i.events.find((e) => e.t >= i.now && e.t <= horizonEnd && e.markets.toLowerCase().includes(group)); // the event must name the asset's group
  const session = occurrences(i.now, undefined, 4).find((o) => o.t > i.now && o.t <= horizonEnd && (!o.window.markets || o.window.markets.includes(i.asset)));
  const catalyst = ev ? { ok: true, why: `event ${ev.name}` } : session ? { ok: true, why: `session window ${session.window.name}` } : { ok: false, why: `no event or session window for ${ASSETS[i.asset].label} in the next ${i.horizonH}h` };
  const htf = htfAgrees(i.side, i.closed4h, i.closed1d);
  const line = narrativeQuote(i.digest, i.claims.narrative, i.asset);
  const narrative = line ? { ok: true, why: `quotes "${line.trim().slice(0, 80)}"` } : { ok: false, why: i.claims.narrative.trim() ? `the quote is not (${MIN_QUOTE_CHARS}+ chars of) a current ${ASSETS[i.asset].group} NARRATIVE line of the digest` : "no narrative quoted" };
  const rr = Math.abs(i.tp - i.entry) / Math.abs(i.entry - i.stop);
  const rrF = { ok: rr >= RR_FACTOR - 1e-9, why: `reward:risk ${rr.toFixed(2)} (needs ${RR_FACTOR})` };
  const factors = { level, catalyst, htf, narrative, rr: rrF };
  return { score: FACTORS.filter((f) => factors[f].ok).length, factors, claims: i.claims };
}

export interface SizeMap { 3: number; 4: number; 5: number }
/** Share (0-1) of the margin-allowed size a score may use: the config's percent for 3, 4 and 5; below 3 it scales down from the 3's. */
export function sizeFraction(score: number, map: SizeMap): number {
  return (score >= 5 ? map[5] : score === 4 ? map[4] : (map[3] * Math.max(score, 0)) / 3) / 100;
}

/** The minimum risk of an entry as a fraction of equity at this score (2 or less uses 2); 0 without a map. */
export type RiskMap = { 2: number; 3: number; 4: number; 5: number };
export const minRiskFrac = (score: number, map?: RiskMap): number => (map ? map[Math.min(5, Math.max(2, score)) as 2 | 3 | 4 | 5] / 100 : 0);

/** The largest quantity (whole size ticks) the margin cap allows at this price and leverage, from the account's margin room. */
export function marginQty(equity: number, usedMargin: number, marginFrac: number, leverage: number, price: number, szDecimals: number): number {
  const room = Math.max(0, marginFrac * equity - usedMargin); // equity (marginBalance), NOT the wallet balance: that one already lost the isolated margin the usedMargin counts again
  const d = 10 ** szDecimals;
  return Math.floor(((room * leverage) / price) * d + 1e-9) / d;
}

export const factorsLine = (c: Confidence) => FACTORS.map((f) => `${f} ${c.factors[f].ok ? "yes" : "NO"}`).join(", ");
export const scoreTag = (c: Confidence) => `conf ${c.score}/5 (${FACTORS.filter((f) => c.factors[f].ok).join(",") || "none"})`;
