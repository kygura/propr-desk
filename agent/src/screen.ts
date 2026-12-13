import { z } from "zod";
import type { State } from "../../client/src/index.js";
import { accountEquity, realizedBalance } from "../../backend/src/account.js";
import { idOf, labelOf as label } from "../../backend/src/assets.js";
import type { Mode } from "./budget.js";
import { isBigMove } from "./context.js";
import { currentStop } from "./breakeven.js";
import { deeperRungs, ladderLine, ladderView } from "./ladder.js";
import { classifyWake } from "./wake.js";

const HOUR = 3_600_000;
export const STOP_NEAR_PCT = 0.3;
type Book = Pick<State, "positions" | "orders" | "mids">;
const pctFrom = (px: number, mid: number) => (Math.abs(px - mid) / mid) * 100;

/** Protective stops within STOP_NEAR_PCT of the price on an asset with an open position. */
export function stopsNear(s: Book): { orderId: string; asset: string; trigger: number; text: string }[] {
  const deeper = deeperRungs(s.orders); // a ladder's rungs share one stop: one trigger
  return s.orders.filter((o) => !deeper.has(o.orderId)).flatMap((o) => {
    const mid = s.mids[o.asset], trigger = Number(o.triggerPrice);
    if (!/stop/.test(o.type) || !(trigger > 0) || !mid || !s.positions.some((p) => p.asset === o.asset)) return [];
    const pct = pctFrom(trigger, mid);
    return pct <= STOP_NEAR_PCT ? [{ orderId: o.orderId, asset: o.asset, trigger, text: `${label(o.asset)} stop ${trigger} is ${pct.toFixed(2)}% from price` }] : [];
  });
}

/** Working non-stop orders (entries, take-profits) whose level is within `nearPct` of the price: "order level touched". */
export function levelsNear(s: Book, nearPct: number): { key: string; asset: string; text: string }[] {
  const deeper = deeperRungs(s.orders); // and one level: its nearest rung
  return s.orders.filter((o) => !deeper.has(o.orderId)).flatMap((o) => {
    const mid = s.mids[o.asset], px = Number(o.price ?? o.triggerPrice);
    if (/stop/.test(o.type) || !(px > 0) || !mid || pctFrom(px, mid) > nearPct) return [];
    return [{ key: `level:${o.asset}:${px}`, asset: o.asset, text: `${label(o.asset)} price ${mid} is within ${nearPct}% of the ${o.type} level ${px}` }];
  });
}

/**
 * HARD triggers go to the senior decider at once: a position that opened, changed or closed, a manual tick, a narrative flip, a move of 0.8% or more.
 * SOFT ones (a stop or order level near price, a stale entry, a smaller move, the quiet backstop) are debounced by their key and go to the manager.
 */
export type TriggerKind = "fill-open-close" | "fill-change" | "event" | "session" | "race" | "vol" | "flip" | "manual" | "bigmove" | "first" | "stop" | "level" | "stale" | "move" | "quiet" | "approach" | "upkeep" | "missed" | "chase";
/** `to: "manager"`: a hard trigger that starts with the manager (which can still hand over) instead of the senior. `asset`: the market it is about (soft triggers of a quiet market are dropped). */
export interface Trigger { tier: "hard" | "soft"; kind: TriggerKind; key: string; reason: string; asset?: string; to?: "manager";
  /** An approach to a level with our own order or stop on it: announced once, so the hourly cap must not drop it. */ capExempt?: boolean }

export interface TriggerIn {
  wake: string; mode: Mode; state?: Book; stale: { orderId: string; asset?: string; text: string }[];
  lastEscalationAt: number | null; now: number; maxQuietHours: number; nearPct: number;
  /** A narrative flip found by the news digest ("narrative flip: gold"): one shot. */
  flip?: string | null;
  /** Assets in the quiet regime: their soft triggers and approach wakes are not escalated (the screener still sees the wake). */
  quiet?: ReadonlySet<string>;
  /** Assets with a resting entry: a (soft) move there goes to the screener first. */
  restingEntry?: ReadonlySet<string>;
}
/**
 * Everything that wants the LLM this wake-up. Exhausted budget: nothing. From 80% only a fill (position opened / changed / closed) counts, soft
 * triggers never do. The first escalation after a fresh install is hard; the quiet-hours backstop is soft (it is exempt from persistence in the gate).
 */
export function triggers(i: TriggerIn): Trigger[] {
  if (i.mode === "exhausted") return [];
  const out: Trigger[] = [];
  const wakes = classifyWake(i.wake);
  for (const w of wakes) if (w.kind === "position-open-close" || w.kind === "position-change") out.push({ tier: "hard", kind: w.kind === "position-change" ? "fill-change" : "fill-open-close", key: `fill:${w.text}`, reason: w.text });
  for (const w of wakes) if (w.kind === "chase") out.push({ tier: "hard", kind: "chase", key: `chase:${w.text}`, reason: w.text }); // a chase ended unfilled: re-chase, re-anchor or stand down
  for (const w of wakes) if (w.kind === "missed") out.push({ tier: "hard", kind: "missed", key: `missed:${w.text}`, reason: w.text }); // the thesis is moving without a resting entry: decide to re-anchor or chase
  for (const w of wakes) if (w.kind === "upkeep") out.push({ tier: "hard", kind: "upkeep", key: `upkeep:${w.text}`, reason: w.text }); // a safety problem the code cannot fix itself
  if (i.mode === "restricted") return out;
  for (const w of wakes) if (w.kind === "event" || w.kind === "session") out.push({ tier: "hard", kind: w.kind, key: `scheduled:${w.text}`, reason: w.text }); // a scheduled catalyst or session window: plan before, react after
  for (const w of wakes) if (w.kind === "race") out.push({ tier: "hard", kind: "race", key: `race:${w.text}`, reason: w.text }); // the 4-hourly race review: re-plan against the standings (not cap-exempt: a cap hit leaves it pending for a retry)
  for (const w of wakes) if (w.kind === "vol") out.push({ tier: "hard", kind: "vol", key: `vol:${w.text}`, reason: w.text, asset: idOf(w.label!) }); // a closed 1h candle expanded or broke its 24h range: a decision is required (same cap rule as the race review)
  if (i.flip) out.push({ tier: "hard", kind: "flip", key: i.flip, reason: i.flip });
  if (wakes.some((w) => w.kind === "manual")) out.push({ tier: "hard", kind: "manual", key: "manual", reason: "manual tick" });
  const big = isBigMove(i.wake);
  if (big) out.push({ tier: "hard", kind: "bigmove", key: `bigmove:${i.wake}`, reason: `big move: ${i.wake}` });
  if (i.lastEscalationAt === null) out.push({ tier: "hard", kind: "first", key: "first", reason: "no escalation yet" });
  if (i.state) {
    for (const s of stopsNear(i.state)) out.push({ tier: "soft", kind: "stop", key: `stop:${s.orderId}:${s.trigger}`, reason: s.text, asset: s.asset });
    for (const l of levelsNear(i.state, i.nearPct)) out.push({ tier: "soft", kind: "level", key: l.key, reason: l.text, asset: l.asset });
  }
  for (const o of i.stale) out.push({ tier: "soft", kind: "stale", key: `stale:${o.orderId}`, reason: o.text, asset: o.asset });
  const move = !big && wakes.find((w) => w.kind === "move");
  if (move && !i.restingEntry?.has(idOf(move.label!))) out.push({ tier: "soft", kind: "move", key: `move:${move.label}`, reason: move.text, asset: idOf(move.label!) });
  // Approach to a key level: active market = hard, run by the manager (it can tighten, cancel, reduce or close, consult the senior as advisor, and hand over for a new position or a flip;
  // with another hard trigger in the same wake the senior runs anyway). A level with our own order or stop on it stays exempt from the hourly cap. Quiet market = screener only.
  for (const w of wakes) if (w.kind === "approach" && !i.quiet?.has(idOf(w.label!))) out.push({ tier: "hard", kind: "approach", key: `approach:${w.text}`, reason: w.text, asset: idOf(w.label!), to: "manager", ...(w.level !== "thesis" && { capExempt: true }) });
  if (i.lastEscalationAt !== null && i.now - i.lastEscalationAt >= i.maxQuietHours * HOUR) out.push({ tier: "soft", kind: "quiet", key: "quiet", reason: `quiet for ${i.maxQuietHours}h` });
  return out.filter((t) => t.tier === "hard" || !t.asset || !i.quiet?.has(t.asset));
}

/** The account line for the model: equity is the account's size; the raw balance is only the wallet left after isolated margin moved out, and is labeled so. */
export const accountText = (a: State["account"]) =>
  `equity (marginBalance) ${accountEquity(a).toFixed(2)} | free margin (availableBalance) ${a.availableBalance} | realized balance ${realizedBalance(a).toFixed(2)} | uPnL ${a.totalUnrealizedPnl} | margin used ${a.totalInitialMargin} | wallet ${a.balance} (after isolated margin: NOT the account size)`;

export interface SnapshotIn {
  now: number; wake: string; state: State; candles: string[]; stale: string[];
  thesis: string; lastDecision: string; news: string | null; sinceEscalationMin: number | null; aggressiveness: string;
  /** Soft triggers that are active but still debouncing ("watching: ..."), and armed breakevens: facts for the screener, not yet a reason to wake the LLM. */
  watch?: string[]; breakevens?: string[];
  /** Levels in reach this session (code-computed), added to session / event plan wakes. */
  reach?: string | null;
  /** Scheduled catalysts coming up ("event: ..."). */
  upcoming?: string[];
}
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
/** Rough token count for English/number-heavy text (3 chars per token is deliberately pessimistic). */
export const estTokens = (s: string) => Math.ceil(s.length / 3);

/** The compact picture of the desk the screener reads (and the decider starts from): well under 2k tokens. */
export function buildSnapshot(i: SnapshotIn): string {
  const { state: s } = i;
  const pos = s.positions.slice(0, 5).map((p) => `POS ${label(p.asset)} ${p.positionSide} ${p.quantity} @${p.entryPrice} uPnL ${p.unrealizedPnl} liq ${p.liquidationPrice ?? "-"} stop ${currentStop(p, s.orders) ?? "NONE"}`);
  const { rest, ladders } = ladderView(s.orders); // a ladder is one LADDER line, not three orders per rung
  const lad = ladders.map((l) => ladderLine(l, s.positions, label));
  const ord = rest.slice(0, 12).map((o) => `ORD ${label(o.asset)} ${o.type} ${o.side} ${o.price ?? o.triggerPrice ?? "-"} qty ${o.quantity}${o.reduceOnly ? " reduce" : ""} id=${o.orderId.slice(-8)}`);
  const a = s.account;
  return cut([
    `${new Date(i.now).toISOString().slice(0, 16).replace("T", " ")}Z wake: ${cut(i.wake, 100)} | aggressiveness ${i.aggressiveness} | last escalation ${i.sinceEscalationMin === null ? "never" : i.sinceEscalationMin + "m ago"}`,
    `${accountText(a)} | mids ${Object.entries(s.mids).map(([k, v]) => `${label(k)} ${v}`).join(" ")}`,
    ...(pos.length ? pos : ["no positions"]), ...(ord.length || lad.length ? [...lad, ...ord] : ["no working orders"]),
    ...i.candles.map((c) => cut(c, 200)), ...i.stale.slice(0, 3).map((x) => cut(x, 200)),
    ...(i.watch ?? []).slice(0, 4).map((x) => cut(`watching: ${x}`, 160)), ...(i.breakevens ?? []).slice(0, 3).map((x) => cut(x, 160)), ...(i.upcoming ?? []).slice(0, 4).map((x) => cut(x, 160)), ...(i.reach ? [cut(i.reach, 700)] : []),
    `thesis: ${cut(i.thesis.replace(/\s+/g, " "), 600)}`,
    `last decision: ${cut(i.lastDecision.replace(/\s+/g, " "), 200)}`,
    `news: ${i.news ? cut(i.news, 1000) : "none yet"}`,
  ].join("\n"), 6000);
}

export const screenSchema = z.object({ escalate: z.boolean(), reason: z.string().default("") });
/** The screener's JSON verdict, tolerant of text around it; null when unreadable. */
export function parseScreen(text: string): { escalate: boolean; reason: string } | null {
  const raw = text.match(/\{[\s\S]*\}/)?.[0];
  if (!raw) return null;
  try {
    const r = screenSchema.safeParse(JSON.parse(raw));
    return r.success ? { escalate: r.data.escalate, reason: r.data.reason.slice(0, 200) } : null;
  } catch {
    return null;
  }
}
