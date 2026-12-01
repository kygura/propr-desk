import { z } from "zod";
import type { State } from "../../client/src/index.js";
import { labelOf as label } from "../../backend/src/assets.js";
import type { Mode } from "./budget.js";
import { isBigMove } from "./context.js";

const HOUR = 3_600_000;
export const STOP_NEAR_PCT = 0.3;
type Book = Pick<State, "positions" | "orders" | "mids">;
const pctFrom = (px: number, mid: number) => (Math.abs(px - mid) / mid) * 100;

/** Protective stops within STOP_NEAR_PCT of the price on an asset with an open position. */
export function stopsNear(s: Book): { orderId: string; trigger: number; text: string }[] {
  return s.orders.flatMap((o) => {
    const mid = s.mids[o.asset], trigger = Number(o.triggerPrice);
    if (!/stop/.test(o.type) || !(trigger > 0) || !mid || !s.positions.some((p) => p.asset === o.asset)) return [];
    const pct = pctFrom(trigger, mid);
    return pct <= STOP_NEAR_PCT ? [{ orderId: o.orderId, trigger, text: `${label(o.asset)} stop ${trigger} is ${pct.toFixed(2)}% from price` }] : [];
  });
}

/** Working non-stop orders (entries, take-profits) whose level is within `nearPct` of the price: "order level touched". */
export function levelsNear(s: Book, nearPct: number): { key: string; text: string }[] {
  return s.orders.flatMap((o) => {
    const mid = s.mids[o.asset], px = Number(o.price ?? o.triggerPrice);
    if (/stop/.test(o.type) || !(px > 0) || !mid || pctFrom(px, mid) > nearPct) return [];
    return [{ key: `level:${o.asset}:${px}`, text: `${label(o.asset)} price ${mid} is within ${nearPct}% of the ${o.type} level ${px}` }];
  });
}

/**
 * HARD triggers go to the senior decider at once: a position that opened, changed or closed, a manual tick, a narrative flip, a move of 0.8% or more.
 * SOFT ones (a stop or order level near price, a stale entry, a smaller move, the quiet backstop) are debounced by their key and go to the manager.
 */
export interface Trigger { tier: "hard" | "soft"; key: string; reason: string }

export interface TriggerIn {
  wake: string; mode: Mode; state?: Book; stale: { orderId: string; text: string }[];
  lastEscalationAt: number | null; now: number; maxQuietHours: number; nearPct: number;
  /** A narrative flip found by the news digest ("narrative flip: gold"): one shot. */
  flip?: string | null;
}
/**
 * Everything that wants the LLM this wake-up. Exhausted budget: nothing. From 80% only a fill (position opened / changed / closed) counts, soft
 * triggers never do. The first escalation after a fresh install is hard; the quiet-hours backstop is soft (it is exempt from persistence in the gate).
 */
export function triggers(i: TriggerIn): Trigger[] {
  if (i.mode === "exhausted") return [];
  const out: Trigger[] = [];
  if (/^position /.test(i.wake)) out.push({ tier: "hard", key: `fill:${i.wake}`, reason: i.wake });
  if (i.mode === "restricted") return out;
  const big = isBigMove(i.wake);
  if (/^(event|session) T[-+]\d+:/.test(i.wake)) out.push({ tier: "hard", key: `scheduled:${i.wake}`, reason: i.wake }); // a scheduled catalyst or session window: plan before, react after
  if (i.flip) out.push({ tier: "hard", key: i.flip, reason: i.flip });
  if (i.wake === "manual") out.push({ tier: "hard", key: "manual", reason: "manual tick" });
  if (big) out.push({ tier: "hard", key: `bigmove:${i.wake}`, reason: `big move: ${i.wake}` });
  if (i.lastEscalationAt === null) out.push({ tier: "hard", key: "first", reason: "no escalation yet" });
  if (i.state) {
    for (const s of stopsNear(i.state)) out.push({ tier: "soft", key: `stop:${s.orderId}:${s.trigger}`, reason: s.text });
    for (const l of levelsNear(i.state, i.nearPct)) out.push({ tier: "soft", key: l.key, reason: l.text });
  }
  for (const o of i.stale) out.push({ tier: "soft", key: `stale:${o.orderId}`, reason: o.text });
  const move = !big && i.wake.match(/^(\S+) [+-]?\d+(?:\.\d+)?% in \d+m$/);
  if (move) out.push({ tier: "soft", key: `move:${move[1]}`, reason: i.wake });
  if (i.lastEscalationAt !== null && i.now - i.lastEscalationAt >= i.maxQuietHours * HOUR) out.push({ tier: "soft", key: "quiet", reason: `quiet for ${i.maxQuietHours}h` });
  return out;
}

export interface SnapshotIn {
  now: number; wake: string; state: State; candles: string[]; stale: string[];
  thesis: string; lastDecision: string; news: string | null; sinceEscalationMin: number | null; aggressiveness: string;
  /** Soft triggers that are active but still debouncing ("watching: ..."), and armed breakevens: facts for the screener, not yet a reason to wake the LLM. */
  watch?: string[]; breakevens?: string[];
  /** Scheduled catalysts coming up ("event: ..."). */
  upcoming?: string[];
}
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
/** Rough token count for English/number-heavy text (3 chars per token is deliberately pessimistic). */
export const estTokens = (s: string) => Math.ceil(s.length / 3);

/** The compact picture of the desk the screener reads (and the decider starts from): well under 2k tokens. */
export function buildSnapshot(i: SnapshotIn): string {
  const { state: s } = i;
  const stopOf = (asset: string) => s.orders.find((o) => o.asset === asset && o.reduceOnly === true && /stop/.test(o.type))?.triggerPrice;
  const pos = s.positions.slice(0, 5).map((p) => `POS ${label(p.asset)} ${p.positionSide} ${p.quantity} @${p.entryPrice} uPnL ${p.unrealizedPnl} liq ${p.liquidationPrice ?? "-"} stop ${stopOf(p.asset) ?? "NONE"}`);
  const ord = s.orders.slice(0, 12).map((o) => `ORD ${label(o.asset)} ${o.type} ${o.side} ${o.price ?? o.triggerPrice ?? "-"} qty ${o.quantity}${o.reduceOnly ? " reduce" : ""} id=${o.orderId.slice(-8)}`);
  const a = s.account;
  return cut([
    `${new Date(i.now).toISOString().slice(0, 16).replace("T", " ")}Z wake: ${cut(i.wake, 100)} | mode ${i.aggressiveness} | last escalation ${i.sinceEscalationMin === null ? "never" : i.sinceEscalationMin + "m ago"}`,
    `bal ${a.balance} upnl ${a.totalUnrealizedPnl} avail ${a.availableBalance} margin ${a.totalInitialMargin} | mids ${Object.entries(s.mids).map(([k, v]) => `${label(k)} ${v}`).join(" ")}`,
    ...(pos.length ? pos : ["no positions"]), ...(ord.length ? ord : ["no working orders"]),
    ...i.candles.map((c) => cut(c, 200)), ...i.stale.slice(0, 3).map((x) => cut(x, 200)),
    ...(i.watch ?? []).slice(0, 4).map((x) => cut(`watching: ${x}`, 160)), ...(i.breakevens ?? []).slice(0, 3).map((x) => cut(x, 160)), ...(i.upcoming ?? []).slice(0, 4).map((x) => cut(x, 160)),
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
