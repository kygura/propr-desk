import { readFileSync, writeFileSync } from "node:fs";
import type { Position } from "../../client/src/index.js";

export interface Armed { at: number; armed: boolean }
/** Breakeven triggers per "asset side" (one position per asset and side): the price that, once crossed, moves the stop to the entry. */
export type BreakevenMap = Record<string, Armed>;
export const beKey = (asset: string, side: string) => `${asset} ${side}`;

export interface BreakevenStore {
  all(): BreakevenMap;
  set(asset: string, side: string, at: number): void;
  replace(next: BreakevenMap): void;
}

/** Persisted in `file` so a restart keeps the plan; a missing or broken file is empty. */
export function createBreakevenStore(file: string | null): BreakevenStore {
  let m: BreakevenMap = {};
  try { m = JSON.parse(readFileSync(file!, "utf8")); } catch { /* none yet */ }
  const save = () => { try { if (file) writeFileSync(file, JSON.stringify(m)); } catch (e) { console.error("could not save breakevens:", (e as Error).message); } };
  return {
    all: () => ({ ...m }),
    set(asset, side, at) { m = { ...m, [beKey(asset, side)]: { at, armed: false } }; save(); },
    replace(next) { m = next; save(); },
  };
}

export interface DueBreakeven { position: Position; at: number }

/**
 * Pure: which breakevens fired. A long fires once the mid is at or above its price, a short at or below. An entry whose position has been
 * seen open and is now gone is dropped (the trade ended); one whose position has not appeared yet (a resting limit entry) is kept.
 * Returns the map without the fired and dropped entries, and marks the ones whose position exists as armed.
 */
export function evalBreakevens(map: BreakevenMap, positions: Position[], mids: Record<string, number | undefined>): { due: DueBreakeven[]; next: BreakevenMap } {
  const next: BreakevenMap = {}, due: DueBreakeven[] = [];
  for (const [k, e] of Object.entries(map)) {
    const p = positions.find((x) => beKey(x.asset, x.positionSide) === k && Number(x.quantity) > 0);
    if (!p) { if (!e.armed) next[k] = e; continue; }
    const mid = mids[p.asset];
    const crossed = mid !== undefined && Number.isFinite(mid) && (p.positionSide === "long" ? mid >= e.at : mid <= e.at);
    if (crossed) due.push({ position: p, at: e.at });
    else next[k] = { ...e, armed: true };
  }
  return { due, next };
}

/** Is a breakeven price on the profit side of the entry (and not already crossed by the mid)? Null when fine. */
export function breakevenError(side: "long" | "short", entry: number, at: number, mid?: number): string | null {
  if (!(at > 0)) return "breakeven price must be positive";
  if (side === "long" ? !(at > entry) : !(at < entry)) return `breakeven ${at} must be ${side === "long" ? "above" : "below"} the entry ${entry}`;
  if (mid !== undefined && (side === "long" ? mid >= at : mid <= at)) return `price ${mid} has already crossed ${at}: use move_stop to move the stop now`;
  return null;
}

export interface BreakevenDeps {
  store: BreakevenStore;
  /** The move_stop tool (its paused / dry / trigger guards apply). */
  moveStop: (a: { position_id: string; asset: string; position_side: string; quantity: number; trigger_price: number; reason: string }) => Promise<string>;
  journal: (line: string) => void;
}

/**
 * One pass of the wake loop: move the stop of every position whose breakeven price has been crossed to its entry, log the event and clear the plan.
 * A refusal (paused) or an error keeps the plan, so the next pass retries; a dry run counts as done (nothing would be sent anyway).
 */
export async function runBreakevens(d: BreakevenDeps, positions: Position[], mids: Record<string, number | undefined>): Promise<number> {
  const map = d.store.all();
  if (!Object.keys(map).length) return 0;
  const { due, next } = evalBreakevens(map, positions, mids);
  let moved = 0;
  for (const { position: p, at } of due) {
    try {
      const out = await d.moveStop({ position_id: p.positionId, asset: p.asset, position_side: p.positionSide, quantity: Number(p.quantity), trigger_price: Number(p.entryPrice), reason: `breakeven: price crossed ${at}` });
      if (/^PAUSED/.test(out)) { next[beKey(p.asset, p.positionSide)] = { at, armed: true }; continue; }
      d.journal(`BREAKEVEN ${p.asset} ${p.positionSide}: price crossed ${at}, stop to entry ${p.entryPrice}${out.startsWith("DRY_RUN") ? " (dry run, not sent)" : ""}`);
      moved++;
    } catch (e) {
      next[beKey(p.asset, p.positionSide)] = { at, armed: true };
      console.error("breakeven move failed, will retry:", (e as Error).message);
    }
  }
  d.store.replace(next);
  return moved;
}
