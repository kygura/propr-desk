import { z } from "zod";
import type { State } from "../../client/src/index.js";
import { labelOf as label } from "../../backend/src/assets.js";
import type { Mode } from "./budget.js";

const HOUR = 3_600_000;
export const STOP_NEAR_PCT = 0.3;

/** A protective stop within STOP_NEAR_PCT of the price on an asset with an open position. */
export function stopNear(s: Pick<State, "positions" | "orders" | "mids">): string | null {
  for (const o of s.orders) {
    const mid = s.mids[o.asset], trig = Number(o.triggerPrice);
    if (!/stop/.test(o.type) || !(trig > 0) || !mid || !s.positions.some((p) => p.asset === o.asset)) continue;
    const pct = (Math.abs(trig - mid) / mid) * 100;
    if (pct <= STOP_NEAR_PCT) return `${label(o.asset)} stop ${trig} is ${pct.toFixed(2)}% from price`;
  }
  return null;
}

export interface EscalateIn {
  wake: string; mode: Mode; state?: Pick<State, "positions" | "orders" | "mids">; staleCount: number;
  lastEscalationAt: number | null; now: number; maxQuietHours: number;
  /** A narrative flip found by the news digest ("narrative flip: gold"): one shot, skips the screener. */
  flip?: string | null;
}
/**
 * Reasons that skip the screener and go straight to the decider (null = ask the screener). A position that opened, changed or closed
 * (a fill) and a stop close to price always count. A manual tick, stale entries and the quiet-hours backstop count only while the budget
 * is below 80%; from 80% nothing else escalates, and when exhausted nothing does.
 */
export function forcedEscalation(i: EscalateIn): string | null {
  if (i.mode === "exhausted") return null;
  if (/^position /.test(i.wake)) return i.wake;
  const near = i.state ? stopNear(i.state) : null;
  if (near) return near;
  if (i.mode === "restricted") return null;
  if (i.flip) return i.flip;
  if (i.wake === "manual") return "manual tick";
  if (i.staleCount > 0) return `${i.staleCount} stale entr${i.staleCount > 1 ? "ies" : "y"}`;
  if (i.lastEscalationAt === null) return "no escalation yet";
  if (i.now - i.lastEscalationAt >= i.maxQuietHours * HOUR) return `quiet for ${i.maxQuietHours}h`;
  return null;
}

export interface SnapshotIn {
  now: number; wake: string; state: State; candles: string[]; stale: string[];
  thesis: string; lastDecision: string; news: string | null; sinceEscalationMin: number | null; aggressiveness: string;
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
