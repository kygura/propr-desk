import type { Order } from "../../client/src/index.js";
import { findLadders, partialRungs } from "./ladder.js";
import { findBrackets, type Bracket } from "./upkeep.js";

const INDEX_ASSETS = new Set(["xyz:SP500", "xyz:XYZ100"]);

/** One resting entry (or one ladder's unfilled rungs) that can be cancelled to free margin. `orderIds` are the entry orders: cancelling an entry takes its stop and take profit legs along. */
export interface ReclaimGroup { asset: string; side: "long" | "short"; orderIds: string[]; rung: number | null; distPct: number; margin: number; why: string }

export interface ReclaimIn {
  /** Margin (USD) still missing for the new entry. */
  needMargin: number;
  /** The new entry's risk-ladder rung. */
  rung: number;
  orders: Order[];
  mids: Record<string, number | undefined>;
  /** The asset's current leverage; null = unknown, so its margin is unknown and it is left alone. */
  leverageOf: (asset: string) => number | null;
  /** The rung an entry order was placed at; null = none recorded. */
  rungOf: (orderId: string) => number | null;
  /** A resting entry farther than this from the mid is stale whatever its rung. Unset = no distance rule. */
  maxEntryDistancePct?: number;
  /** The new entry's asset: a resting index entry is never cancelled for a non-index one. */
  newAsset?: string;
  /** The new entry's own asset and side: that is the `replaces` path's job, never reclaimed. */
  exclude?: { asset: string; side: "long" | "short" };
}

/**
 * Which resting entries to cancel so a higher-rung entry gets the margin. Only resting limit entry brackets are candidates (never a position, its stop or take profit, or a
 * reduce-only order); a ladder's unfilled rungs are one group, and a ladder with a part-filled rung is already in play, so it is left alone. A group is eligible when its rung
 * (the highest of its rungs) is lower than the new one, when it has no recorded rung (placed before rungs were kept: the lowest), or when its nearest entry is stale by distance
 * and its rung is not higher than the new one (a higher-rung resting entry is never cancelled for distance). A group on an index asset (S&P 500, Nasdaq 100) is never cancelled
 * when the new entry is on another asset type (`newAsset` is set and is not an index).
 * Taken in the order: no rung, lowest rung, farthest from the mid, until `needMargin` is freed (all eligible ones when that is not enough).
 */
export function planReclaim(a: ReclaimIn): { groups: ReclaimGroup[]; freed: number } {
  if (!(a.needMargin > 0)) return { groups: [], freed: 0 };
  const brackets = findBrackets(a.orders), ladders = findLadders(brackets);
  const inLadder = new Set(ladders.flatMap((l) => l.rungs.map((r) => r.entryId)));
  const sets: Bracket[][] = [...ladders.filter((l) => !partialRungs(a.orders, l).length).map((l) => l.rungs), ...brackets.filter((b) => !inLadder.has(b.entryId)).map((b) => [b])];
  const groups = sets.flatMap((set): ReclaimGroup[] => {
    const { asset, side } = set[0]!, lev = a.leverageOf(asset);
    if ((a.exclude && a.exclude.asset === asset && a.exclude.side === side) || lev === null || !(lev > 0)) return [];
    const ranks = set.map((b) => a.rungOf(b.entryId)).filter((r): r is number => r !== null), rung = ranks.length ? Math.max(...ranks) : null;
    const mid = a.mids[asset], distPct = mid && mid > 0 ? Math.min(...set.map((b) => (Math.abs(b.price - mid) / mid) * 100)) : 0; // no mid: staleness is not asserted
    if (INDEX_ASSETS.has(asset) && a.newAsset !== undefined && !INDEX_ASSETS.has(a.newAsset)) return [];
    const stale = a.maxEntryDistancePct !== undefined && distPct > a.maxEntryDistancePct && (rung === null || rung <= a.rung);
    const why = rung === null ? "no rung recorded" : rung < a.rung ? `R${rung} is below R${a.rung}` : stale ? `${distPct.toFixed(2)}% from the mid, over ${a.maxEntryDistancePct}%` : "";
    if (!why) return [];
    return [{ asset, side, orderIds: set.map((b) => b.entryId), rung, distPct, margin: set.reduce((s, b) => s + b.qty * b.price, 0) / lev, why }];
  });
  groups.sort((x, y) => (x.rung ?? 0) - (y.rung ?? 0) || y.distPct - x.distPct); // null = 0: below R1, so first
  const out: ReclaimGroup[] = [];
  let freed = 0;
  for (const g of groups) { if (freed >= a.needMargin) break; out.push(g); freed += g.margin; }
  return { groups: out, freed };
}
