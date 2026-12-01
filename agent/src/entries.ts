import type { Order, Position } from "../../client/src/index.js";
import { currentStop } from "./breakeven.js";

/** A position as last seen, with its stop and the price then: kept across ticks and restarts to tell how it ended. */
export interface Seen { asset: string; side: "long" | "short"; stop: number | null; mid: number | null; unrealizedPnl: number }
export const NEAR_STOP_PCT = 0.5;

export function snapshotSeen(positions: Position[], orders: Order[], mids: Record<string, number | undefined>): Seen[] {
  return positions.filter((p) => Number(p.quantity) > 0).map((p) => ({ asset: p.asset, side: p.positionSide, stop: currentStop(p, orders), mid: mids[p.asset] ?? null, unrealizedPnl: Number(p.unrealizedPnl) }));
}

const pctFrom = (a: number, b: number) => (Math.abs(a - b) / b) * 100;

/**
 * Assets whose position was seen before and is gone now, and ended at its STOP (so a voluntary close or a take-profit does not start the re-entry cooldown).
 * It counts as a stop-out when the position had a stop and either the price now is at or beyond it, or the position was losing and the last price seen was within
 * NEAR_STOP_PCT of the stop. The Propr trades feed would say it exactly; this uses what the agent already polls and survives restarts because `before` is persisted.
 */
export function detectStopouts(before: Seen[], after: Pick<Position, "asset" | "positionSide" | "quantity">[], mids: Record<string, number | undefined>): string[] {
  const open = new Set(after.filter((p) => Number(p.quantity) > 0).map((p) => `${p.asset} ${p.positionSide}`));
  const out = new Set<string>();
  for (const s of before) {
    if (open.has(`${s.asset} ${s.side}`) || s.stop === null) continue;
    const mid = mids[s.asset];
    const beyond = mid !== undefined && (s.side === "long" ? mid <= s.stop : mid >= s.stop);
    const nearBefore = s.unrealizedPnl < 0 && s.mid !== null && pctFrom(s.mid, s.stop) <= NEAR_STOP_PCT;
    if (beyond || nearBefore) out.add(s.asset);
  }
  return [...out];
}
