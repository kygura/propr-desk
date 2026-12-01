import type { Order, Position } from "../../client/src/index.js";
import { tickPx } from "./chase.js";
import { findBrackets, type Bracket } from "./upkeep.js";

type Side = "long" | "short";
export const MAX_RUNGS = 5;
export type Distribution = "equal" | "deeper";

/** Rung prices nearest-the-mid first, with each rung's weight and the weighted average price. */
export interface LadderShape { px: number[]; w: number[]; avg: number }

const average = (px: number[], w: number[]) => px.reduce((s, p, i) => s + p * w[i]!, 0) / w.reduce((s, x) => s + x, 0);

/**
 * The rungs of a zone: `rungs` prices evenly spread over it, on the market's price tick, nearest rung first (a short's is the lowest, a long's the highest).
 * "deeper" weighs the rungs 1, 2, 3 ... so the better-priced end (away from the mid) gets more size; "equal" weighs them alike. A zone too narrow for its rungs is refused.
 */
export function ladderShape(a: { asset: string; side: Side; from: number; to: number; rungs: number; distribution: Distribution }): LadderShape {
  const n = a.rungs, lo = Math.min(a.from, a.to), hi = Math.max(a.from, a.to);
  if (!Number.isInteger(n) || n < 2 || n > MAX_RUNGS) throw new Error(`a ladder has 2 to ${MAX_RUNGS} rungs (got ${n})`);
  const near = a.side === "short" ? lo : hi, deep = a.side === "short" ? hi : lo;
  const px = Array.from({ length: n }, (_, i) => tickPx(near + ((deep - near) * i) / (n - 1), a.asset));
  if (new Set(px).size < n) throw new Error(`the zone ${lo}-${hi} is too narrow for ${n} rungs on this market's price tick (${px.join(", ")}): use fewer rungs or a wider zone`);
  const w = px.map((_, i) => (a.distribution === "equal" ? 1 : i + 1));
  return { px, w, avg: average(px, w) };
}

/** `total` split over the rungs by weight in whole size ticks (largest remainder, a tie to the deeper rung, so the sum is `total` exactly); a rung that rounds to zero is dropped. */
export function splitLadder(shape: LadderShape, total: number, szDecimals: number): { px: number; qty: number }[] {
  const d = 10 ** szDecimals, sum = shape.w.reduce((s, x) => s + x, 0);
  const raw = shape.w.map((x) => (total * x * d) / sum + 1e-9), q = raw.map(Math.floor);
  const left = Math.round(total * d) - q.reduce((s, x) => s + x, 0);
  raw.map((r, i) => [r - q[i]!, i] as const).sort((a, b) => b[0] - a[0] || b[1] - a[1]).slice(0, Math.max(0, left)).forEach(([, i]) => q[i]!++);
  return shape.px.map((px, i) => ({ px, qty: q[i]! / d })).filter((r) => r.qty > 0);
}

/** The size-weighted average price of rungs as they will really be placed. */
export const avgPrice = (rungs: { px: number; qty: number }[]) => average(rungs.map((r) => r.px), rungs.map((r) => r.qty));

/**
 * A ladder is what the desk shows of one: two or more resting entry brackets on one asset and side that share the same stop and take profit (Propr orders carry no tag of
 * ours; a relever, a restart or a partial fill leave this signature as it was). Rungs are nearest-the-mid first.
 */
export interface Ladder { key: string; asset: string; side: Side; stop: number; tp: number; rungs: Bracket[] }

export function findLadders(brackets: Bracket[]): Ladder[] {
  const by = new Map<string, Bracket[]>();
  for (const b of brackets) { const k = `${b.asset}|${b.side}|${b.stop}|${b.tp}`; by.set(k, [...(by.get(k) ?? []), b]); }
  return [...by].filter(([, r]) => r.length >= 2).map(([key, r]) => {
    const rungs = r.sort((a, b) => (a.side === "short" ? a.price - b.price : b.price - a.price));
    return { key, asset: rungs[0]!.asset, side: rungs[0]!.side, stop: rungs[0]!.stop, tp: rungs[0]!.tp, rungs };
  });
}

/** `hit` and every other rung of its ladders (a bracket in no ladder stands for itself). */
export function withLadderMates(all: Bracket[], hit: Bracket[]): Bracket[] {
  const ids = new Set(hit.map((h) => h.entryId));
  for (const l of findLadders(all)) if (l.rungs.some((r) => ids.has(r.entryId))) l.rungs.forEach((r) => ids.add(r.entryId));
  return all.filter((b) => ids.has(b.entryId));
}

/** The orders without the rungs of any ladder (entries and their legs), and the ladders: one line per ladder instead of three orders per rung. */
export function ladderView(orders: Order[]): { rest: Order[]; ladders: Ladder[] } {
  const ladders = findLadders(findBrackets(orders)), hid = new Set(ladders.flatMap((l) => l.rungs.flatMap((r) => [r.entryId, ...r.legIds])));
  return { rest: orders.filter((o) => !hid.has(o.orderId)), ladders };
}

/** One state line for a ladder: its zone, the rungs still resting, the shared stop and take profit, and the position on that side (what has filled so far). */
export function ladderLine(l: Ladder, positions: Pick<Position, "asset" | "positionSide" | "quantity" | "entryPrice">[], name: (asset: string) => string = (a) => a, id: (orderId: string) => string = (s) => s): string {
  const px = l.rungs.map((r) => r.price), pos = positions.find((p) => p.asset === l.asset && p.positionSide === l.side);
  const avg = average(px, l.rungs.map((r) => r.qty));
  return `LADDER ${name(l.asset)} ${l.side} zone ${Math.min(...px)}-${Math.max(...px)}: ${l.rungs.length} rungs resting [${l.rungs.map((r) => `${r.price} x${r.qty} id=${id(r.entryId)}`).join(", ")}] avg ${+avg.toFixed(4)} SL ${l.stop} TP ${l.tp}; ${pos ? `position so far ${pos.quantity} @ ${pos.entryPrice}` : "nothing filled yet"}; cancel_order ladder=true on any rung id cancels them all`;
}

/** What the missed-fill wake looks at: a ladder is ONE bracket (its nearest rung, keyed by the ladder), so it wakes once, not once per rung. */
export function wakeBrackets(brackets: Bracket[]): { orderId: string; asset: string; side: Side; price: number }[] {
  const ladders = findLadders(brackets), inLadder = new Set(ladders.flatMap((l) => l.rungs.map((r) => r.entryId)));
  return [
    ...brackets.filter((b) => !inLadder.has(b.entryId)).map((b) => ({ orderId: b.entryId, asset: b.asset, side: b.side, price: b.price })),
    ...ladders.map((l) => ({ orderId: l.key, asset: l.asset, side: l.side, price: l.rungs[0]!.price })),
  ];
}

/** Ids of the orders (entries and legs) of every rung but the nearest of each ladder: they repeat the nearest rung's stop and take profit and are not separate levels to approach. */
export const deeperRungs = (orders: Order[]): Set<string> => new Set(findLadders(findBrackets(orders)).flatMap((l) => l.rungs.slice(1).flatMap((r) => [r.entryId, ...r.legIds])));

/** A ladder's stale rungs flag together: keep the first per ladder and say so (cancel_order ladder=true drops them all). */
export function dedupeStale<T extends { orderId: string; text: string }>(stale: T[], orders: Order[]): T[] {
  const ladders = findLadders(findBrackets(orders)), seen = new Set<string>();
  return stale.flatMap((s) => {
    const l = ladders.find((x) => x.rungs.some((r) => r.entryId === s.orderId));
    if (!l) return [s];
    if (seen.has(l.key)) return [];
    seen.add(l.key);
    return [{ ...s, text: `${s.text} [one of ${l.rungs.length} rungs of a ladder: cancel_order ladder=true cancels them all]` }];
  });
}
