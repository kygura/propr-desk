// Volatility watcher, the T-90 event plan duty and the refusal reviewer. Code finds a volatile 1h candle from market data (no calendar), or a T-90 event wake, and forces a
// decision; a second model reads the decider's refusals.
// Everything here is pure or takes its effects as arguments, so main.ts owns the clock, the desk and the model calls.
import { z } from "zod";
import { ASSET_IDS, labelOf, idOf, type AssetId } from "../../backend/src/assets.js";
import type { Candle } from "../../backend/src/candles.js";
import { atr } from "../../backend/src/guards.js";
import type { State } from "../../client/src/index.js";
import { eventMatches } from "./events.js";
import type { RaceStanding } from "./race.js";
import { classifyWake } from "./wake.js";

const HOUR = 3_600_000, MIN = 60_000;
/** The breakout looks at the high / low of this many closed 1h candles before the last one. */
export const BREAKOUT_BARS = 24;
/** A failed candle read (or a dropped wake) is tried again after this long. */
export const VOL_RETRY_MS = 5 * MIN;

export interface VolSignal { asset: AssetId; dir: "up" | "down"; reason: string }

export interface VolIn {
  asset: AssetId;
  /** Closed 1h candles, oldest first (the one still forming is not in it). */
  closed1h: Candle[];
  now: number; k: number;
  /** When the last volatility wake of this asset was handled (the ledger), or null. */
  lastFiredAt: number | null;
  cooldownMin: number;
}

const n2 = (x: number) => x.toFixed(2);

/**
 * Fires when the last closed 1h candle either has a true range of at least `k` x the ATR14 of the 14 candles before it (so the spike does not inflate its own
 * baseline), or closes outside the high / low of the BREAKOUT_BARS closed candles before it. Silent for `cooldownMin` after a firing, and silent for a candle that a
 * firing already followed (a restart or a short cooldown must not serve one candle twice).
 */
export function volSignals(i: VolIn): VolSignal | null {
  const rows = i.closed1h, last = rows.at(-1), prev = rows.at(-2);
  if (!last || !prev) return null;
  if (i.lastFiredAt !== null && (i.now - i.lastFiredAt < i.cooldownMin * MIN || i.lastFiredAt >= last.t + HOUR)) return null;
  const reasons: string[] = [];
  let dir: "up" | "down" = last.c >= last.o ? "up" : "down";
  const base = atr(rows.slice(0, -1)), range = Math.max(last.h - last.l, Math.abs(last.h - prev.c), Math.abs(last.l - prev.c));
  if (base !== null && base > 0 && range >= i.k * base) reasons.push(`1h range ${n2(range)} is ${(range / base).toFixed(1)} x the ATR14 ${n2(base)} (limit ${i.k} x)`);
  if (rows.length > BREAKOUT_BARS) {
    const before = rows.slice(-BREAKOUT_BARS - 1, -1), hi = Math.max(...before.map((r) => r.h)), lo = Math.min(...before.map((r) => r.l));
    if (last.c > hi) { dir = "up"; reasons.push(`1h close ${last.c} broke above the ${BREAKOUT_BARS}h high ${hi}`); }
    else if (last.c < lo) { dir = "down"; reasons.push(`1h close ${last.c} broke below the ${BREAKOUT_BARS}h low ${lo}`); }
  }
  return reasons.length ? { asset: i.asset, dir, reason: reasons.join("; ") } : null;
}

/** The wake text of a signal, and its inverse: classifyWake reads "vol <label> <dir>: <reason>". */
export const volWake = (s: VolSignal) => `vol ${labelOf(s.asset)} ${s.dir}: ${s.reason}`;
export const volsOf = (wake: string): VolSignal[] =>
  classifyWake(wake).flatMap((w) => (w.kind === "vol" ? [{ asset: idOf(w.label!), dir: w.dir!, reason: w.text.replace(/^vol \S+ (up|down): /, "") }] : []));

/** The block that opens the decider's message for a volatile market. */
export const volBlock = (s: VolSignal) =>
  `VOLATILITY on ${s.asset} (move ${s.dir}): ${s.reason}. A decision is required: open an entry on ${s.asset} (any mode, the normal rules apply) or call decline_required with trigger vol and the check that blocks it.`;

/** What a wake obliges the decider to do for one asset: a volatility wake (enter), or a T-90 event wake (plan). `reason` of an event is "<name> (<markets>) at <time>". */
export interface Duty { trigger: "vol" | "event"; asset: AssetId; dir?: "up" | "down"; reason: string }
export const dutyKey = (trigger: string, asset: string) => `${trigger}|${asset}`;
const tag = (d: Pick<Duty, "trigger">) => d.trigger.toUpperCase();

/** The duties of a wake: one per volatile asset, and one per asset in an event's markets for each T-90 (pre) event wake. */
export function dutiesOf(wake: string): Duty[] {
  const events = classifyWake(wake).flatMap((w) => {
    const m = w.kind === "event" ? w.text.match(/^event T-\d+: (.*) \(([^()]*)\) at \S+$/) : null;
    return m ? ASSET_IDS.filter((a) => eventMatches({ markets: m[2]! }, a)).map((asset): Duty => ({ trigger: "event", asset, reason: `${m[1]} (${m[2]}) at ${w.text.slice(w.text.lastIndexOf(" at ") + 4)}` })) : [];
  });
  return [...volsOf(wake).map((s): Duty => ({ trigger: "vol", asset: s.asset, dir: s.dir, reason: s.reason })), ...events];
}

/** The blocks that open the decider's message: one per volatile asset, one per event (listing its assets in scope). */
export function dutyBlocks(duties: Duty[]): string[] {
  const out = duties.filter((d) => d.trigger === "vol").map((d) => volBlock({ asset: d.asset, dir: d.dir!, reason: d.reason }));
  for (const reason of new Set(duties.filter((d) => d.trigger === "event").map((d) => d.reason))) {
    out.push(`EVENT T-90: ${reason}. A plan is required before the T-30 blackout: write the expected flow into the thesis (update_thesis) and place resting entries positioned for it (a ladder at the level the flow should reach, or resting entries on both sides of the range), or call decline_required with trigger event and the check that blocks it. Assets in scope: ${duties.filter((d) => d.trigger === "event" && d.reason === reason).map((d) => d.asset).join(", ")}.`);
  }
  return out;
}

/** Why a refusal can be given. The first six the code can verify at call time; the last three are the decider's judgment (accepted, marked unverified for the reviewer). */
export const VOL_CHECKS = ["no_valid_level", "bias_against_move", "stop_beyond_liquidation", "blackout", "margin_full", "entry_limit_reached", "reentry_cooldown", "already_positioned", "quiet_regime"] as const;
export type VolCheck = (typeof VOL_CHECKS)[number];
export const JUDGMENT_CHECKS: readonly VolCheck[] = ["no_valid_level", "bias_against_move", "stop_beyond_liquidation"];

export interface Decline { check: VolCheck; detail: string; verified: boolean }
export type Outcome = "entered" | "positioned" | "declined" | "ignored";

/** A position or a resting entry on the asset, on `side` (any side when null): what "already positioned" and an event plan's "positioned" rest on. */
export const heldSide = (s: Pick<State, "positions" | "orders">, asset: string, side: "long" | "short" | null) =>
  s.positions.some((p) => p.asset === asset && (!side || p.positionSide === side)) ||
  s.orders.some((o) => o.asset === asset && o.reduceOnly !== true && o.type === "limit" && (!side || o.side === (side === "long" ? "buy" : "sell")));

/**
 * What happened to the duties of one tick: filled by open_bracket (an entry on the asset) and decline_required (a refusal). `standing` is filled by main before the follow-up:
 * the assets of an event wake that already hold a position or resting entry on the thesis side (that counts as a plan).
 */
export function createDutyRun(duties: Duty[]) {
  const entered = new Set<string>(), declined = new Map<string, Decline>(), standing = new Set<string>();
  return {
    duties, entered, declined, standing,
    outcome: (d: Duty): Outcome => entered.has(d.asset) || (d.trigger === "event" && standing.has(d.asset)) ? (d.trigger === "event" ? "positioned" : "entered") : declined.has(dutyKey(d.trigger, d.asset)) ? "declined" : "ignored",
  };
}
export type DutyRun = ReturnType<typeof createDutyRun>;

// --- the reviewer -------------------------------------------------------------------------------------------------------

export const reviewSchema = z.object({ verdict: z.enum(["valid", "invalid"]), objection: z.string().default("") });
/** The reviewer's JSON verdict, tolerant of text around it; null when unreadable (the caller counts that as valid). */
export function parseReview(text: string): { verdict: "valid" | "invalid"; objection: string } | null {
  const raw = text.match(/\{[\s\S]*\}/)?.[0];
  if (!raw) return null;
  try {
    const r = reviewSchema.safeParse(JSON.parse(raw));
    return r.success ? { verdict: r.data.verdict, objection: r.data.objection.replace(/\s+/g, " ").trim().slice(0, 300) } : null;
  } catch {
    return null;
  }
}

/** The rows of the thesis tables (its Levels), and the newest journaled BIAS line. */
export const levelsLines = (thesis: string) => thesis.split("\n").filter((l) => l.trim().startsWith("|")).join("\n").slice(0, 1500);
export const biasLine = (journal: string) => journal.split("\n").reverse().find((l) => /\bBIAS\s+(long|short|flat)\b/i.test(l))?.slice(0, 300) ?? "BIAS: none journaled";

/** Positions and working orders of one asset, one line each. */
export function bookLines(s: Pick<State, "positions" | "orders">, asset: string): string {
  const pos = s.positions.filter((p) => p.asset === asset).map((p) => `POS ${p.positionSide} ${p.quantity} @${p.entryPrice} uPnL ${p.unrealizedPnl}`);
  const ord = s.orders.filter((o) => o.asset === asset).map((o) => `ORD ${o.type} ${o.side} ${o.price ?? o.triggerPrice ?? "-"} qty ${o.quantity}${o.reduceOnly ? " reduce" : ""}`);
  return [...pos, ...ord].join("\n") || "no position, no working orders";
}

export const raceLine = (r: RaceStanding | null) =>
  r ? `Race: #${r.rank}, realized $${Math.round(r.realizedPnl)}, ${r.nextCheckpoint === null || r.gapToNext === null ? "at the top checkpoint" : `$${Math.round(r.gapToNext)} to #${r.nextCheckpoint}`}, ${Math.round(r.hoursLeft)}h left` : "Race: unavailable";

export interface ReviewIn { duty: Duty; decline: Decline | null; levels: string; bias: string; book: string; race: string }
/** The reviewer's whole input for one asset. */
export const reviewInput = (i: ReviewIn) => [
  dutyBlocks([i.duty])[0]!,
  i.decline ? `The decider declined: ${i.decline.check} (${i.decline.verified ? "verified by code" : "UNVERIFIED, the decider's own claim"}): ${i.decline.detail}` : "The decider made no decision on this market (no entry, no plan, no decline).",
  `Thesis levels:\n${i.levels || "none"}`, i.bias, `Book on ${i.duty.asset}:\n${i.book}`, i.race,
].join("\n\n");

export interface FollowUp {
  run: DutyRun;
  /** volReview in the config: off = only the outcomes are journaled. */
  on: boolean;
  journal: (line: string) => void;
  /** Whether the budget still allows a model call (checked before the reviews and again before the re-run). */
  budgetOk: () => boolean;
  /** One review call: the model's raw text. May throw: that counts as a valid refusal. */
  review: (d: Duty, decline: Decline | null) => Promise<string>;
  /** The decider once more, in the same tick and tier, with this text in front of its message. */
  rerun: (prefix: string) => Promise<void>;
}

/**
 * After the decider ran: journal what happened to each volatility wake; review the refusals that code did not verify (and the ones with no decision); when the reviewer
 * rejects any, run the decider ONE more time with the objections in front. Nothing is reviewed after the re-run.
 */
export async function volFollowUp(d: FollowUp): Promise<void> {
  const outcomes = (note = "") => { for (const x of d.run.duties) d.journal(`${tag(x)} ${x.asset} ${d.run.outcome(x)}${note}`); };
  const decl = (x: Duty) => d.run.declined.get(dutyKey(x.trigger, x.asset)) ?? null;
  outcomes();
  if (!d.on) return;
  const todo = d.run.duties.filter((x) => { const o = d.run.outcome(x); return o === "ignored" || (o === "declined" && !decl(x)!.verified); });
  if (!todo.length) return;
  if (!d.budgetOk()) { d.journal("REVIEW skipped: the budget does not allow another model call"); return; }
  const objections: string[] = [];
  for (const x of todo) {
    let v: { verdict: "valid" | "invalid"; objection: string } | null = null, note = "";
    try {
      v = parseReview(await d.review(x, decl(x)));
      if (!v) note = "unreadable answer, counted as valid";
    } catch (e) {
      note = `review failed (${String((e as Error).message).slice(0, 100)}), counted as valid`;
    }
    d.journal(`${tag(x)} REVIEW ${x.asset} ${v?.verdict ?? "valid"}: ${v?.objection || note}`);
    if (v?.verdict === "invalid") objections.push(`REVIEW: your refusal on ${x.asset} was rejected: ${v.objection || "no specific blocker was named"}. ${x.trigger === "vol" ? "Open an entry" : "Place the plan"} or decline with a different check.`);
  }
  if (!objections.length) return;
  if (!d.budgetOk()) { d.journal("re-run skipped: the budget does not allow a senior call"); return; }
  await d.rerun(`${objections.join("\n")}\nThis is your one re-run this tick: the picture below is from before your first run, so call get_state first.\n\n`);
  outcomes(" (after review)");
}
