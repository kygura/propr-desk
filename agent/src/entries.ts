import type { Order, Position } from "../../client/src/index.js";
import { currentStop } from "./breakeven.js";

/** A position as last seen, with its stop and the price then: kept across ticks and restarts to tell how it ended. */
export interface Seen { asset: string; side: "long" | "short"; stop: number | null; mid: number | null; unrealizedPnl: number; entry?: number; qty?: number }
/** How a closed position ended: `pnl` is an estimate (exit vs entry), a win is pnl > 0. */
export interface Outcome { asset: string; side: "long" | "short"; pnl: number; closedAt: number }
export const NEAR_STOP_PCT = 0.5;

export function snapshotSeen(positions: Position[], orders: Order[], mids: Record<string, number | undefined>): Seen[] {
  return positions.filter((p) => Number(p.quantity) > 0).map((p) => ({ asset: p.asset, side: p.positionSide, stop: currentStop(p, orders), mid: mids[p.asset] ?? null, unrealizedPnl: Number(p.unrealizedPnl), entry: Number(p.entryPrice), qty: Number(p.quantity) }));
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

/**
 * The outcome of every position that was seen before and is gone now. The desk gives no realized P&L here, so it is estimated: exit (the stop for a stop-out, else
 * the price now) against the entry, times the size; a snapshot from before entry / size were kept falls back to the last unrealized P&L. `stopped` is detectStopouts' answer.
 */
export function detectCloses(before: Seen[], after: Pick<Position, "asset" | "positionSide" | "quantity">[], mids: Record<string, number | undefined>, stopped: string[], at: number): Outcome[] {
  const open = new Set(after.filter((p) => Number(p.quantity) > 0).map((p) => `${p.asset} ${p.positionSide}`));
  return before.filter((s) => !open.has(`${s.asset} ${s.side}`)).map((s) => {
    const exit = stopped.includes(s.asset) && s.stop !== null ? s.stop : (mids[s.asset] ?? s.mid);
    const pnl = exit !== null && s.entry && s.qty ? (s.side === "long" ? exit - s.entry : s.entry - exit) * s.qty : s.unrealizedPnl;
    return { asset: s.asset, side: s.side, pnl, closedAt: at };
  });
}
