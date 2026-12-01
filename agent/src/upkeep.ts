import { ASSETS, isAsset, labelOf } from "../../backend/src/assets.js";
import { liquidationPrice, STOP_LIQ_SHARE } from "../../backend/src/limits.js";
import { capError, exposureUsd, leverageGuardError, liquidationStopError } from "../../backend/src/schema.js";
import { leverageOk, type DeskClient, type LeverageEntry, type LeverageInfo, type Order, type Position, type State } from "../../client/src/index.js";
import { currentStop, planFromOrder, type BreakevenStore } from "./breakeven.js";
import { marginQty } from "./confidence.js";
import { MAX_ENTRY_NOTIONAL, MAX_MARGIN_FRAC } from "./constants.js";

const MIN = 60_000;
export const LEV_REFRESH_MS = 10 * MIN;

type Side = "long" | "short";
type Book = Pick<State, "positions" | "orders">;

/** A resting limit entry with its stop and take-profit legs (the bracket group). */
export interface Bracket { asset: string; side: Side; qty: number; price: number; stop: number; tp: number; entryId: string; legIds: string[] }

/** The resting entry brackets: a limit entry, not reduce-only, with a stop leg and a take-profit leg of the same order group (same asset and side when the desk gives no group). Others are not ours to re-place. */
export function findBrackets(orders: Order[]): Bracket[] {
  const entries = orders.filter((o) => o.reduceOnly !== true && o.type === "limit" && o.status !== "partially_filled" && isAsset(o.asset) && (o.positionSide === "long" || o.positionSide === "short"));
  return entries.flatMap((o) => {
    const lonely = !o.orderGroupId && entries.filter((e) => e.asset === o.asset && e.positionSide === o.positionSide).length === 1;
    const legs = orders.filter((x) => x.reduceOnly === true && x.asset === o.asset && x.positionSide === o.positionSide && (o.orderGroupId ? x.orderGroupId === o.orderGroupId : lonely && !x.orderGroupId));
    const stop = legs.find((x) => /stop/.test(x.type)), tp = legs.find((x) => /take_profit/.test(x.type));
    const [price, sl, tpPx, qty] = [Number(o.price), Number(stop?.triggerPrice), Number(tp?.triggerPrice), Number(o.quantity)];
    return stop && tp && price > 0 && sl > 0 && tpPx > 0 && qty > 0 ? [{ asset: o.asset, side: o.positionSide as Side, qty, price, stop: sl, tp: tpPx, entryId: o.orderId, legIds: [stop.orderId, tp.orderId] }] : [];
  });
}

/** The highest whole leverage up to `cap` at which the stop is inside the liquidation buffer (null: none, even 1x). */
export function maxLeverage(side: Side, entry: number, stop: number, cap: number): number | null {
  for (let l = Math.floor(cap); l >= 1; l--) if (liquidationStopError(side, entry, stop, l) === null) return l;
  return null;
}

/** The furthest stop that still passes the liquidation buffer at `leverage` (to the cent, on the safe side). */
export function furthestStop(side: Side, entry: number, leverage: number): number {
  const liq = liquidationPrice(side, entry, leverage), limit = entry + (liq - entry) * STOP_LIQ_SHARE;
  let stop = side === "long" ? Math.ceil(limit * 100) / 100 : Math.floor(limit * 100) / 100;
  for (let i = 0; i < 20 && liquidationStopError(side, entry, stop, leverage) !== null; i++) stop = Math.round((stop + (side === "long" ? 0.01 : -0.01)) * 100) / 100;
  return stop;
}

export interface EntryFix { asset: string; from: number; to: number; brackets: Bracket[] }
export interface StopFix { position: Position; from: number; stop: number; leverage: number }
export interface UpkeepPlan { entries: EntryFix[]; stops: StopFix[]; skips: { key: string; text: string }[] }

/**
 * Pure: what keeps the account inside the liquidation buffer. A resting entry whose stop fails it at the asset's leverage gets a lower leverage (the highest that passes, for every
 * entry on the asset) and is re-placed; an open position whose stop fails it gets a tighter stop (leverage never changes under an open position).
 */
export function planUpkeep(s: Book, levs: LeverageInfo[]): UpkeepPlan {
  const plan: UpkeepPlan = { entries: [], stops: [], skips: [] };
  const brackets = findBrackets(s.orders);
  for (const asset of new Set(brackets.map((b) => b.asset))) {
    const lev = levs.find((l) => l.asset === asset), mine = brackets.filter((b) => b.asset === asset);
    if (!lev || lev.marginMode !== "isolated") continue;
    const failing = mine.filter((b) => liquidationStopError(b.side, b.price, b.stop, lev.leverage) !== null);
    if (!failing.length) continue;
    const label = labelOf(asset), skip = (why: string) => plan.skips.push({ key: `skip:${asset}`, text: `UPKEEP ${label}: ${failing.length} resting entr${failing.length > 1 ? "ies fail" : "y fails"} the liquidation buffer at ${lev.leverage}x but ${why}: left alone` });
    if (s.positions.some((p) => p.asset === asset)) { skip("the asset has an open position (leverage cannot change)"); continue; }
    const ids = new Set(mine.flatMap((b) => [b.entryId, ...b.legIds]));
    if (s.orders.some((o) => o.asset === asset && !ids.has(o.orderId))) { skip("other orders rest on the asset (leverage cannot change while any does)"); continue; }
    const to = Math.min(...failing.map((b) => maxLeverage(b.side, b.price, b.stop, lev.max) ?? 0));
    if (to < 1) { skip("no leverage up to the maximum puts its stop inside the buffer"); continue; }
    plan.entries.push({ asset, from: lev.leverage, to, brackets: mine });
  }
  for (const p of s.positions) {
    const lev = levs.find((l) => l.asset === p.asset), entry = Number(p.entryPrice), stop = currentStop(p, s.orders);
    if (!lev || lev.marginMode !== "isolated" || stop === null || !(entry > 0) || liquidationStopError(p.positionSide, entry, stop, lev.leverage) === null) continue;
    plan.stops.push({ position: p, from: stop, stop: furthestStop(p.positionSide, entry, lev.leverage), leverage: lev.leverage });
  }
  return plan;
}

/** `LIQ` lines for get_state: the liquidation estimate, the farthest allowed stop and whether each resting entry's and open position's stop is inside the buffer. */
export function liqLines(s: Book, levs: LeverageEntry[]): string[] {
  const by = new Map(levs.filter(leverageOk).map((l) => [l.asset, l]));
  const line = (kind: string, asset: string, side: Side, entry: number, stop: number | null) => {
    const lev = by.get(asset);
    if (!lev || !(entry > 0)) return [];
    const liq = liquidationPrice(side, entry, lev.leverage), limit = entry + (liq - entry) * STOP_LIQ_SHARE;
    const head = `LIQ ${kind} ${labelOf(asset)} ${side} entry=${entry} at ${lev.leverage}x: liq_est=${liq.toFixed(2)} farthest_stop=${limit.toFixed(2)}`;
    if (stop === null) return [`${head} stop=NONE`];
    const used = Math.abs(stop - entry) / Math.abs(liq - entry), ok = liquidationStopError(side, entry, stop, lev.leverage) === null;
    return [`${head} stop=${stop} buffer_used=${Math.round(used * 100)}% ${ok ? "OK" : `OUTSIDE the ${STOP_LIQ_SHARE * 100}% limit (the agent re-levers or tightens it itself; max leverage ${maxLeverage(side, entry, stop, lev.max) ?? "none"}x)`}`];
  };
  return [
    ...findBrackets(s.orders).flatMap((b) => line("ORDER", b.asset, b.side, b.price, b.stop)),
    ...s.positions.flatMap((p) => line("POS", p.asset, p.positionSide, Number(p.entryPrice), currentStop(p, s.orders))),
  ];
}

export interface UpkeepDeps {
  client: Pick<DeskClient, "state" | "leverage" | "cancel" | "setLeverage" | "bracket">;
  /** The move_stop tool (its paused / dry / only-tighten guards apply). */
  moveStop: (a: { position_id: string; asset: string; position_side: string; quantity: number; trigger_price: number; reason: string }) => Promise<string>;
  dry: () => boolean;
  paused: () => boolean;
  journal: (line: string) => void;
  /** Shown in the heartbeat as degraded. */
  fail: (msg: string) => void;
  breakeven?: BreakevenStore;
  now?: () => number;
}

const okLevs = (l: LeverageEntry[]) => l.filter(leverageOk);

/**
 * The autonomous upkeep pass, in code (like the breakeven pass), called every poll with the cached desk state. It only touches the desk when the cached state
 * looks wrong, and then decides on fresh state and leverage. Each fix is attempted at most every 10 minutes (30 in a dry run). Re-placing an entry is upkeep, not a new
 * entry: it bypasses the daily entry limit, the confidence score, the regime and the offset / level rules, but keeps the margin, notional-cap and liquidation guards
 * (the size is cut to fit). If the re-place fails the account is left flat, loudly: journaled and noted as degraded.
 */
export function createUpkeep(d: UpkeepDeps) {
  const now = () => d.now?.() ?? Date.now();
  let levs: LeverageInfo[] = [], levAt = -Infinity;
  const until = new Map<string, number>();
  const due = (key: string) => now() >= (until.get(key) ?? 0);
  const hold = (key: string) => until.set(key, now() + (d.dry() ? 30 : 10) * MIN);

  async function fixEntries(fix: EntryFix): Promise<boolean> {
    const label = labelOf(fix.asset), cfg = ASSETS[fix.asset as keyof typeof ASSETS];
    const what = fix.brackets.map((b) => `${b.side} ${b.qty} @ ${b.price} SL ${b.stop} TP ${b.tp}`).join("; ");
    const desc = `UPKEEP ${label}: stop outside the liquidation buffer at ${fix.from}x: cancel [${what}], set leverage ${fix.to}x, re-place the same`;
    if (d.paused()) { d.journal(`PAUSED, not done: ${desc}`); return false; }
    if (d.dry()) { d.journal(`DRY would: ${desc}`); return false; }
    d.journal(desc);
    const note = `upkeep: stop outside the liquidation buffer at ${fix.from}x`;
    const be = d.breakeven?.all() ?? {};
    try {
      for (const b of fix.brackets) for (const id of [b.entryId, ...b.legIds]) {
        const r = await d.client.cancel({ orderId: id, note });
        if (r.failed?.length) throw new Error(`cancel ${id} failed: ${r.failed[0]!.error}`);
      }
      await d.client.setLeverage({ asset: fix.asset as keyof typeof ASSETS, leverage: fix.to, note });
      const after = await d.client.state(), marginMode = levs.find((l) => l.asset === fix.asset)?.marginMode ?? "isolated";
      const dec = cfg.szDecimals, tick = 10 ** dec, balance = Number(after.account.balance);
      let used = Number(after.account.totalInitialMargin), added = 0;
      for (const b of fix.brackets) {
        const room = Math.max(0, cfg.capNotional - exposureUsd(b.asset as keyof typeof ASSETS, after.positions, after.orders, after.mids) - added);
        const byMargin = marginQty(balance, used, MAX_MARGIN_FRAC, fix.to, b.price, dec);
        const byCap = Math.floor((room / b.price) * tick + 1e-9) / tick, byEntry = Math.floor((MAX_ENTRY_NOTIONAL / b.price) * tick + 1e-9) / tick;
        const qty = Math.min(b.qty, byMargin, byCap, byEntry);
        if (qty < 1 / tick - 1e-12) throw new Error(`no size fits at ${fix.to}x (margin allows ${byMargin}, cap room ${byCap}): not re-placed`);
        const guard = leverageGuardError({ asset: b.asset as keyof typeof ASSETS, side: b.side, ref: b.price, stop: b.stop, leverage: fix.to, marginMode }) ?? capError(b.asset as keyof typeof ASSETS, exposureUsd(b.asset as keyof typeof ASSETS, after.positions, after.orders, after.mids) + added, qty * b.price);
        if (guard) throw new Error(guard);
        const r = await d.client.bracket({ asset: b.asset as keyof typeof ASSETS, side: b.side, quantity: qty, stop: b.stop, takeProfit: b.tp, entryPrice: b.price, note });
        used += (qty * b.price) / fix.to; added += qty * b.price;
        const id = r.orderIds[0];
        d.journal(`UPKEEP ${label}: re-placed ${b.side} ${qty}${qty < b.qty ? ` (cut from ${b.qty} to fit the margin / cap)` : ""} @ ${b.price} SL ${b.stop} TP ${b.tp} at ${fix.to}x, margin ~${Math.round((qty * b.price) / fix.to)}`);
        const plan = Object.values(be).find((p) => p.orderId === b.entryId);
        if (plan && id) { d.breakeven!.dropOrder(b.entryId); d.breakeven!.add(planFromOrder({ orderId: id, asset: b.asset, side: b.side, at: plan.at }, after.positions)); }
      }
      return true;
    } catch (e) {
      const msg = `upkeep on ${label} failed: ${(e as Error).message}`;
      d.journal(`UPKEEP FAILED: ${msg}. The entries may be gone (flat is the safe state): check get_state and re-enter by hand if still wanted.`);
      d.fail(msg.slice(0, 100));
      return false;
    }
  }

  async function fixStop(fix: StopFix): Promise<boolean> {
    const p = fix.position, label = labelOf(p.asset);
    const desc = `UPKEEP ${label} ${p.positionSide}: stop ${fix.from} is outside the liquidation buffer at ${fix.leverage}x: tighten it to ${fix.stop}`;
    if (d.paused()) { d.journal(`PAUSED, not done: ${desc}`); return false; }
    try {
      const out = await d.moveStop({ position_id: p.positionId, asset: p.asset, position_side: p.positionSide, quantity: Number(p.quantity), trigger_price: fix.stop, reason: "upkeep: stop outside the liquidation buffer" });
      d.journal(out.startsWith("DRY_RUN") ? `DRY would: ${desc}` : desc);
      return !out.startsWith("DRY_RUN") && !out.startsWith("PAUSED");
    } catch (e) {
      const msg = `upkeep stop on ${label} failed: ${(e as Error).message}`;
      d.journal(`UPKEEP FAILED: ${msg}. The stop is still ${fix.from}, outside the liquidation buffer: act on it.`);
      d.fail(msg.slice(0, 100));
      return false;
    }
  }

  /** One pass over the cached positions and orders; returns the number of fixes made. */
  return async function run(cached: Book): Promise<number> {
    if (!cached.orders.length) return 0;
    try {
      if (now() - levAt > LEV_REFRESH_MS) { levs = okLevs(await d.client.leverage()); levAt = now(); }
    } catch { return 0; }
    const first = planUpkeep(cached, levs);
    if (!first.entries.length && !first.stops.length && !first.skips.length) return 0;
    if (![...first.entries.map((e) => `entry:${e.asset}`), ...first.stops.map((s) => `stop:${s.position.positionId}`), ...first.skips.map((s) => s.key)].some(due)) return 0;
    let fresh: State;
    try { fresh = await d.client.state(); levs = okLevs(await d.client.leverage()); levAt = now(); } catch { return 0; } // decide on fresh data only
    const plan = planUpkeep(fresh, levs);
    let done = 0;
    for (const s of plan.skips) if (due(s.key)) { d.journal(s.text); hold(s.key); }
    for (const f of plan.entries) { const k = `entry:${f.asset}`; if (!due(k)) continue; hold(k); if (await fixEntries(f)) done++; }
    for (const f of plan.stops) { const k = `stop:${f.position.positionId}`; if (!due(k)) continue; hold(k); if (await fixStop(f)) done++; }
    if (done) levAt = -Infinity;
    return done;
  };
}
