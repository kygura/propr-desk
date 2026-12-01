import type { Order, Position } from "../../client/src/index.js";
import { waitingLegIds } from "../../backend/src/schema.js";
import { readState, writeAtomic } from "./atomic.js";

const MIN = 60_000;
export const BACKOFF_MIN = [1, 2, 5, 10]; // retry delays after a failed move

/**
 * A breakeven plan: once the mid crosses `at`, the stop of ONE position moves to its entry. A plan made with open_bracket belongs to that entry order
 * (`orderId`) and waits for a NEW position (one not in `before`) to appear on the asset and side; it never inherits a position by asset and side alone.
 * One made with set_breakeven belongs to a position (`positionId`) from the start.
 */
export interface Plan {
  id: string; asset: string; side: "long" | "short"; at: number;
  orderId?: string; before: string[]; positionId?: string;
  failures: number; nextTryAt: number;
  /** Set once the breakeven has fired while an entry of that asset and side still rests (a ladder's later rungs): the position size the stop was moved for. If the position grows, the stop is extended to the whole of it. */
  firedQty?: number;
}
export type BreakevenMap = Record<string, Plan>;

export interface BreakevenStore {
  all(): BreakevenMap;
  add(plan: Plan): void;
  /** The entry order was cancelled by us: its plan goes with it. */
  dropOrder(orderId: string): void;
  replace(next: BreakevenMap): void;
}

const valid = (raw: unknown): BreakevenMap | null => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return Object.values(raw).every((p) => p && typeof p.id === "string" && typeof p.at === "number" && Array.isArray(p.before)) ? (raw as BreakevenMap) : null;
};

/** Persisted atomically in `file`; a missing file is empty, a corrupt one is moved aside and noted (the plans are lost, loudly). */
export function createBreakevenStore(file: string | null): BreakevenStore {
  let m: BreakevenMap = readState(file, valid).value ?? {};
  const save = () => { try { if (file) writeAtomic(file, JSON.stringify(m)); } catch (e) { console.error("could not save breakevens:", (e as Error).message); } };
  return {
    all: () => ({ ...m }),
    add(plan) { m = { ...m, [plan.id]: plan }; save(); },
    dropOrder(orderId) { const next = Object.fromEntries(Object.entries(m).filter(([, p]) => p.orderId !== orderId)); if (Object.keys(next).length !== Object.keys(m).length) { m = next; save(); } },
    replace(next) { m = next; save(); },
  };
}

export const planFromOrder = (o: { orderId: string; asset: string; side: "long" | "short"; at: number }, positions: Pick<Position, "positionId" | "asset" | "positionSide">[]): Plan => ({
  id: `order:${o.orderId}`, asset: o.asset, side: o.side, at: o.at, orderId: o.orderId,
  before: positions.filter((p) => p.asset === o.asset && p.positionSide === o.side).map((p) => p.positionId), failures: 0, nextTryAt: 0,
});
export const planFromPosition = (p: Pick<Position, "positionId" | "asset" | "positionSide">, at: number): Plan => ({
  id: `position:${p.positionId}`, asset: p.asset, side: p.positionSide, at, before: [], positionId: p.positionId, failures: 0, nextTryAt: 0,
});

/** The protective stop of a position: the tightest working reduce-only stop on its asset that closes it (highest for a long, lowest for a short). The stop legs of entries that still rest are theirs, not the position's. */
export function currentStop(p: Pick<Position, "asset" | "positionSide">, orders: Order[]): number | null {
  const waiting = waitingLegIds(orders);
  const stops = orders.filter((o) => o.reduceOnly === true && /stop/.test(o.type) && o.asset === p.asset && o.side === (p.positionSide === "long" ? "sell" : "buy") && !waiting.has(o.orderId)).map((o) => Number(o.triggerPrice)).filter((n) => n > 0);
  return stops.length ? (p.positionSide === "long" ? Math.max(...stops) : Math.min(...stops)) : null;
}

export interface DueBreakeven { plan: Plan; position: Position; /** the stop to extend to the whole position (a fired plan whose position grew), instead of the entry */ extend?: number }
export interface BreakevenEval { due: DueBreakeven[]; next: BreakevenMap; dropped: { plan: Plan; why: string }[] }

/**
 * Pure: what the plans do now. A plan waits for its entry order's position (a new position id on the asset and side), is dropped when the entry order is gone
 * (cancelled, expired) without a position having appeared, or when its position is gone, or when the stop is already at or past the entry. Otherwise it is due once the
 * mid has crossed its price (long at or above, short at or below), unless it is backing off after a failure. Fired plans are not in `next`.
 */
export function evalBreakevens(map: BreakevenMap, positions: Position[], orders: Order[], mids: Record<string, number | undefined>, now: number): BreakevenEval {
  const next: BreakevenMap = {}, due: DueBreakeven[] = [], dropped: BreakevenEval["dropped"] = [];
  for (const plan0 of Object.values(map)) {
    let plan = plan0;
    if (plan.positionId === undefined) {
      const filled = positions.find((x) => x.asset === plan.asset && x.positionSide === plan.side && Number(x.quantity) > 0 && !plan.before.includes(x.positionId));
      if (filled) plan = { ...plan, positionId: filled.positionId };
      else if (plan.orderId && orders.some((o) => o.orderId === plan.orderId)) { next[plan.id] = plan; continue; } // still resting
      else { dropped.push({ plan, why: "its entry order is gone and no new position appeared" }); continue; }
    }
    const pos = positions.find((x) => x.positionId === plan.positionId && Number(x.quantity) > 0);
    if (!pos) { dropped.push({ plan, why: "its position is gone" }); continue; }
    const stop = currentStop(pos, orders), entry = Number(pos.entryPrice);
    if (plan.firedQty !== undefined) { // fired already: only watching for the position to grow (a later rung filled), then the stop it got covers the whole of it
      if (Number(pos.quantity) > plan.firedQty + 1e-9 && stop !== null && now >= plan.nextTryAt) due.push({ plan, position: pos, extend: stop });
      else next[plan.id] = plan;
      continue;
    }
    if (stop !== null && (pos.positionSide === "long" ? stop >= entry : stop <= entry)) { dropped.push({ plan, why: `the stop ${stop} is already at or past the entry ${entry}` }); continue; }
    const mid = mids[pos.asset];
    const crossed = mid !== undefined && Number.isFinite(mid) && (pos.positionSide === "long" ? mid >= plan.at : mid <= plan.at);
    if (crossed && now >= plan.nextTryAt) due.push({ plan, position: pos });
    else next[plan.id] = plan;
  }
  return { due, next, dropped };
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
  /** The move_stop tool (its paused / dry / only-tighten guards apply). */
  moveStop: (a: { position_id: string; asset: string; position_side: string; quantity: number; trigger_price: number; reason: string }) => Promise<string>;
  /** Positions and working orders fetched right now: the cached poll is only used to see that something is due. */
  fresh: () => Promise<{ positions: Position[]; orders: Order[] }>;
  journal: (line: string) => void;
  now?: () => number;
}

/**
 * One pass of the wake loop. When a plan looks due on the cached poll, fetch the positions and orders again and decide on those: move the stop of a position whose
 * breakeven price has been crossed to its entry, log it, clear the plan. A refusal (paused) keeps the plan; a dry run counts as done; an error is journaled and
 * retried after 1, 2, 5, then 10 minutes.
 */
export async function runBreakevens(d: BreakevenDeps, cached: { positions: Position[]; orders: Order[] }, mids: Record<string, number | undefined>): Promise<number> {
  const now = d.now?.() ?? Date.now();
  const map = d.store.all();
  if (!Object.keys(map).length) return 0;
  const first = evalBreakevens(map, cached.positions, cached.orders, mids, now);
  if (!first.due.length) { for (const x of first.dropped) d.journal(`BREAKEVEN plan dropped (${x.plan.asset} ${x.plan.side} at ${x.plan.at}): ${x.why}`); d.store.replace(first.next); return 0; }
  let state;
  try { state = await d.fresh(); } catch (e) { d.journal(`BREAKEVEN could not refresh positions: ${(e as Error).message}`); return 0; }
  const { due, next, dropped } = evalBreakevens(map, state.positions, state.orders, mids, now);
  for (const x of dropped) d.journal(`BREAKEVEN plan dropped (${x.plan.asset} ${x.plan.side} at ${x.plan.at}): ${x.why}`);
  let moved = 0;
  for (const { plan, position: p, extend } of due) {
    try {
      const to = extend ?? Number(p.entryPrice);
      const out = await d.moveStop({ position_id: p.positionId, asset: p.asset, position_side: p.positionSide, quantity: Number(p.quantity), trigger_price: to, reason: extend === undefined ? `breakeven: price crossed ${plan.at}` : `breakeven: position grew from ${plan.firedQty} to ${p.quantity}, stop ${to} extended to all of it` });
      if (/^PAUSED/.test(out)) { next[plan.id] = plan; continue; }
      d.journal(extend === undefined ? `BREAKEVEN ${p.asset} ${p.positionSide}: price crossed ${plan.at}, stop to entry ${p.entryPrice}${out.startsWith("DRY_RUN") ? " (dry run, not sent)" : ""}` : `BREAKEVEN ${p.asset} ${p.positionSide}: position grew to ${p.quantity}, stop ${to} now covers all of it${out.startsWith("DRY_RUN") ? " (dry run, not sent)" : ""}`);
      moved++;
      // an entry of that side still rests (a ladder's later rung): keep watching, so a rung that fills later gets the breakeven stop too
      if (state.orders.some((o) => o.asset === p.asset && o.reduceOnly !== true && o.type === "limit" && o.positionSide === p.positionSide)) next[plan.id] = { ...plan, positionId: p.positionId, firedQty: Number(p.quantity), failures: 0, nextTryAt: 0 };
    } catch (e) {
      const failures = plan.failures + 1, wait = BACKOFF_MIN[Math.min(failures, BACKOFF_MIN.length) - 1]!;
      next[plan.id] = { ...plan, failures, nextTryAt: now + wait * MIN };
      d.journal(`BREAKEVEN move failed (attempt ${failures}) for ${p.asset} ${p.positionSide}: ${(e as Error).message}; retry in ${wait}m`);
    }
  }
  d.store.replace(next);
  return moved;
}
