import { ASSETS, isAsset, labelOf } from "../../backend/src/assets.js";
import { liquidationPrice, STOP_LIQ_SHARE } from "../../backend/src/limits.js";
import { capError, exposureUsd, leverageGuardError, liquidationStopError, triggerError } from "../../backend/src/schema.js";
import { leverageOk, type DeskClient, type LeverageEntry, type LeverageInfo, type Order, type Position, type State } from "../../client/src/index.js";
import { currentStop, planFromOrder, type BreakevenStore } from "./breakeven.js";
import { marginQty } from "./confidence.js";
import { MAX_ENTRY_NOTIONAL, MAX_MARGIN_FRAC } from "./constants.js";
import { notify } from "./notify.js";
import { accountEquity } from "../../backend/src/account.js";

const MIN = 60_000;
export const LEV_REFRESH_MS = 10 * MIN;
export const NOSTOP_CONFIRM_MS = 30_000;

type Side = "long" | "short";
type Book = Pick<State, "positions" | "orders">;

/** A resting limit entry with its stop and take-profit legs (the bracket group). */
export interface Bracket { asset: string; side: Side; qty: number; price: number; stop: number; tp: number; entryId: string; legIds: string[]; /** when the entry was created (ms), if the desk says */ at?: number }

/** The resting entry brackets: a limit entry, not reduce-only, with a stop leg and a take-profit leg of the same order group (same asset and side when the desk gives no group). Others are not ours to re-place. */
export function findBrackets(orders: Order[]): Bracket[] {
  const entries = orders.filter((o) => o.reduceOnly !== true && o.type === "limit" && o.status !== "partially_filled" && isAsset(o.asset) && (o.positionSide === "long" || o.positionSide === "short"));
  return entries.flatMap((o) => {
    const lonely = !o.orderGroupId && entries.filter((e) => e.asset === o.asset && e.positionSide === o.positionSide).length === 1;
    // Propr labels a bracket's exit legs by their own order side (a short's stop/TP come back positionSide "long"), so legs match on the order group, or on the opposite order side.
    const legs = orders.filter((x) => x.reduceOnly === true && x.asset === o.asset && (o.orderGroupId ? x.orderGroupId === o.orderGroupId : lonely && !x.orderGroupId && x.side !== o.side));
    const stop = legs.find((x) => /stop/.test(x.type)), tp = legs.find((x) => /take_profit/.test(x.type));
    const [price, sl, tpPx, qty] = [Number(o.price), Number(stop?.triggerPrice), Number(tp?.triggerPrice), Number(o.quantity)];
    const at = Date.parse(o.createdAt ?? "");
    return stop && tp && price > 0 && sl > 0 && tpPx > 0 && qty > 0 ? [{ asset: o.asset, side: o.positionSide as Side, qty, price, stop: sl, tp: tpPx, entryId: o.orderId, legIds: [stop.orderId, tp.orderId], ...(Number.isFinite(at) && { at }) }] : [];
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
export interface UpkeepPlan { entries: EntryFix[]; stops: StopFix[]; /** Open positions with no stop order at all: a decider matter, at once. */ unprotected: Position[]; skips: { key: string; text: string }[] }

/**
 * Pure: what keeps the account inside the liquidation buffer. A resting entry whose stop fails it is cancelled and re-placed at a lower leverage (Propr changes leverage only while
 * no order rests on the asset, which is never the case with a position: its stop rests). An open position whose stop fails it gets the stop tightened to the furthest passing price;
 * one with no stop at all is reported in `unprotected`.
 */
export function planUpkeep(s: Book, levs: LeverageInfo[]): UpkeepPlan {
  const plan: UpkeepPlan = { entries: [], stops: [], unprotected: [], skips: [] };
  const brackets = findBrackets(s.orders);
  for (const asset of new Set(brackets.map((b) => b.asset))) {
    const lev = levs.find((l) => l.asset === asset), mine = brackets.filter((b) => b.asset === asset);
    if (!lev || lev.marginMode !== "isolated") continue;
    const failing = mine.filter((b) => liquidationStopError(b.side, b.price, b.stop, lev.leverage) !== null);
    if (!failing.length) continue;
    const label = labelOf(asset), skip = (why: string) => plan.skips.push({ key: `skip:${asset}`, text: `UPKEEP ${label}: ${failing.length} resting entr${failing.length > 1 ? "ies fail" : "y fails"} the liquidation buffer at ${lev.leverage}x but ${why}: left alone` });
    // Propr changes leverage only while no order rests on the asset (13307): the entries are cancelled (their legs go with them) and re-placed, on an asset with nothing else on it
    if (s.positions.some((p) => p.asset === asset)) { skip("the asset has an open position (its own orders would keep Propr from changing leverage)"); continue; }
    const ids = new Set(mine.flatMap((b) => [b.entryId, ...b.legIds]));
    if (s.orders.some((o) => o.asset === asset && !ids.has(o.orderId))) { skip("other orders rest on the asset (Propr changes leverage only while none does)"); continue; }
    const to = Math.min(...failing.map((b) => maxLeverage(b.side, b.price, b.stop, lev.max) ?? 0));
    if (to < 1) { skip("no leverage up to the maximum puts its stop inside the buffer"); continue; }
    plan.entries.push({ asset, from: lev.leverage, to, brackets: mine });
  }
  for (const p of s.positions) {
    const lev = levs.find((l) => l.asset === p.asset), entry = Number(p.entryPrice), stop = currentStop(p, s.orders);
    if (stop === null && Number(p.quantity) > 0) plan.unprotected.push(p);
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

/** What the brackets were, for a journal line or a message that lets the decider re-place them by hand. */
export const bracketsText = (bs: Bracket[]) => bs.map((b) => `${b.side} ${b.qty} @ ${b.price} SL ${b.stop} TP ${b.tp}`).join("; ");

/** A cancel that finds the order already gone (cancelled with its parent entry, filled, expired) is a success. */
export async function cancelQuiet(client: Pick<DeskClient, "cancel">, id: string, note: string): Promise<void> {
  try {
    const r = await client.cancel({ orderId: id, note });
    const bad = r.failed?.find((f) => !GONE.test(f.error));
    if (bad) throw new Error(`cancel ${id} failed: ${bad.error}`);
  } catch (e) {
    if (!GONE.test((e as Error).message) && (e as { status?: number }).status !== 404) throw e;
  }
}

export interface ReleverDeps {
  client: Pick<DeskClient, "state" | "leverage" | "cancel" | "setLeverage" | "bracket" | "reduce">;
  journal: (line: string) => void;
  /** Shown in the heartbeat as degraded. */
  fail: (msg: string) => void;
  breakeven?: BreakevenStore;
}
/** `notPlaced`: the brackets that were cancelled and are NOT back on the book (the ones to hand over, and only those). `emergency`: what was done or could not be done about a position left without a stop. */
export type ReleverResult = { status: "ok" } | { status: "refused"; why: string } | { status: "aborted" | "failed"; why: string; notPlaced: Bracket[]; emergency: string[] };
/** The one-line hand-over for a failed or aborted relever: what happened, and exactly what to re-place. */
export const releverHandover = (r: Extract<ReleverResult, { notPlaced: Bracket[] }>, to: number) => `${r.why}${r.emergency.length ? ` (${r.emergency.join("; ")})` : ""}; ${r.notPlaced.length ? `NOT re-placed, re-place if still wanted at <= ${to}x: ${bracketsText(r.notPlaced)}` : "nothing else to re-place (what is gone filled or rests)"}`;

/** The bracket whose stop an unprotected position should get: the same side, the entry price nearest the position's own, then the tightest stop. */
export function pickBracket(brackets: Bracket[], side: Side, entryPrice: number): Bracket | undefined {
  return brackets.filter((b) => b.side === side).sort((a, b) => Math.abs(a.price - entryPrice) - Math.abs(b.price - entryPrice) || (side === "long" ? b.stop - a.stop : a.stop - b.stop))[0];
}

/**
 * After a relever went wrong (an entry filled, or a step failed): look at the account as it is NOW. A position without a stop gets an emergency stop at the stop of the bracket it
 * came from; if the price has already crossed that stop, the position is closed at market instead (reduce-only). Brackets that are resting or filled are not "not placed".
 */
export async function afterTrouble(d: ReleverDeps, fix: EntryFix, placed: Set<string>, note: string): Promise<{ notPlaced: Bracket[]; emergency: string[] }> {
  const label = labelOf(fix.asset), id = fix.asset as keyof typeof ASSETS;
  try {
    const cur = await d.client.state(), emergency: string[] = [];
    const resting = new Set(cur.orders.map((o) => o.orderId)), mine = cur.positions.filter((x) => x.asset === fix.asset);
    for (const p of mine) {
      if (currentStop(p, cur.orders) !== null) continue; // the position's own stop (a resting entry's leg is not one)
      const b = pickBracket(fix.brackets, p.positionSide, Number(p.entryPrice)), qty = Number(p.quantity), mid = cur.mids[fix.asset];
      if (!b) { emergency.push(`the ${p.positionSide} position ${p.quantity} has NO stop and no bracket stop to copy`); continue; }
      try {
        if (mid !== undefined && triggerError(p.positionSide, "stop_market", b.stop, mid)) { // the price is already past the stop: it would trigger at once, so close
          await d.client.reduce({ positionId: p.positionId, asset: id, positionSide: p.positionSide, quantity: qty, type: "market", note });
          emergency.push(`price ${mid} was already past the stop ${b.stop}: the ${p.positionSide} position ${p.quantity} was CLOSED at market`);
        } else {
          await d.client.reduce({ positionId: p.positionId, asset: id, positionSide: p.positionSide, quantity: qty, type: "stop_market", triggerPrice: b.stop, note });
          emergency.push(`emergency stop ${b.stop} placed for the ${p.positionSide} position ${p.quantity}`);
        }
      } catch (e) {
        emergency.push(`the ${p.positionSide} position ${p.quantity} has NO stop and the emergency stop at ${b.stop} failed: ${(e as Error).message}`);
      }
    }
    const filled = new Set<string>(); // a position means one of that side's entries filled: the one nearest its entry price
    for (const p of mine) {
      const c = fix.brackets.filter((b) => b.side === p.positionSide && !resting.has(b.entryId) && !placed.has(b.entryId)).sort((a, b) => Math.abs(a.price - Number(p.entryPrice)) - Math.abs(b.price - Number(p.entryPrice)))[0];
      if (c) filled.add(c.entryId);
    }
    return { notPlaced: fix.brackets.filter((b) => !placed.has(b.entryId) && !resting.has(b.entryId) && !filled.has(b.entryId)), emergency };
  } catch (e) {
    return { notPlaced: fix.brackets.filter((b) => !placed.has(b.entryId)), emergency: [`could not re-read ${label} to check its positions for a stop: ${(e as Error).message}`] };
  }
}

/**
 * Change an asset's leverage under its resting entry brackets, as one code-driven sequence (Propr refuses the change while any order rests on the asset, and cancelling an
 * entry takes its stop and take-profit legs with it): check the guards the re-place will face (nothing is cancelled if they fail), cancel the entries, re-read the state and
 * ABORT if anything filled (the legs stay), cancel any leg left, set the leverage and read it back, then re-place every bracket identically, upkeep-flagged (structural
 * guards only), with the size cut to the margin and notional caps. The re-place is not a new entry. "failed" means orders were cancelled and not all re-placed: the caller must
 * hand the brackets to someone who can re-place them. The caller has already handled pause and dry run, and checked the liquidation buffer at the new leverage.
 */
export async function releverBrackets(d: ReleverDeps, fix: EntryFix, st: State, marginMode: string, note: string, who: string, desc: string): Promise<ReleverResult> {
  const label = labelOf(fix.asset), cfg = ASSETS[fix.asset as keyof typeof ASSETS];
  const dec = cfg.szDecimals, tick = 10 ** dec, balance = accountEquity(st.account), id = fix.asset as keyof typeof ASSETS;
  // Check everything that can be checked BEFORE anything is cancelled: the structural guards the re-place will face (the margin the cancelled orders free is credited, the real check comes after).
  const mine = new Set(fix.brackets.flatMap((b) => [b.entryId, ...b.legIds]));
  const rest = st.orders.filter((o) => !mine.has(o.orderId));
  let freed = fix.brackets.reduce((s, b) => s + (b.qty * b.price) / fix.from, 0);
  for (const b of fix.brackets) {
    const room = cfg.capNotional - exposureUsd(id, st.positions, rest, st.mids);
    const q = Math.min(b.qty, marginQty(balance, Math.max(0, Number(st.account.totalInitialMargin) - freed), MAX_MARGIN_FRAC, fix.to, b.price, dec), Math.floor((Math.max(0, room) / b.price) * tick + 1e-9) / tick, Math.floor((MAX_ENTRY_NOTIONAL / b.price) * tick + 1e-9) / tick);
    const bad = q < 1 / tick - 1e-12 ? `no size fits at ${fix.to}x` : leverageGuardError({ asset: id, side: b.side, ref: b.price, stop: b.stop, leverage: fix.to, marginMode });
    if (bad) { d.journal(`${who} ${label}: cannot re-place at ${fix.to}x (${bad}): nothing cancelled, the entry is left as it is`); return { status: "refused", why: bad }; }
    freed = 0; // credit the freed margin once
  }
  d.journal(desc);
  const be = d.breakeven?.all() ?? {};
  const placed = new Set<string>(); // entry ids (old) of the brackets back on the book
  try {
    // 1. cancel the entries only, so a fill can no longer add to a position; the stop and take-profit legs stay until we know nothing filled (Propr drops them with the entry)
    for (const b of fix.brackets) await cancelQuiet(d.client, b.entryId, note);
    const mid = await d.client.state();
    if (mid.positions.some((p) => p.asset === fix.asset) || mid.orders.some((o) => o.asset === fix.asset && o.status === "partially_filled")) {
      const why = `${who.toLowerCase()} on ${label} aborted: an entry filled (partly) meanwhile`;
      // Propr drops a bracket's legs with its entry, so the position may now have NO stop: look, and put one back.
      const { notPlaced, emergency } = await afterTrouble(d, fix, placed, note);
      d.journal(`${who} ABORTED ${label}: partial fill, leverage unchanged. Cancelled and NOT re-placed: ${notPlaced.length ? bracketsText(notPlaced) : "none (it filled)"}. ${emergency.length ? emergency.join("; ") : "The position still has its stop."}`);
      d.fail(why.slice(0, 100));
      notify({ priority: "urgent", tags: ["rotating_light"], title: `${who} ABORTED ${label}`, body: `${why}. ${emergency.join("; ")}${emergency.length ? ". " : ""}Not re-placed: ${notPlaced.length ? bracketsText(notPlaced) : "none (it filled)"}` });
      return { status: "aborted", why, notPlaced, emergency };
    }
    // 2. nothing filled: the legs that are still there, then the leverage, read back
    for (const b of fix.brackets) for (const leg of b.legIds) await cancelQuiet(d.client, leg, note);
    await d.client.setLeverage({ asset: id, leverage: fix.to, note });
    const now = (await d.client.leverage()).filter(leverageOk).find((l) => l.asset === fix.asset);
    if (now?.leverage !== fix.to) throw new Error(`the desk reports ${now?.leverage ?? "no"}x after the change to ${fix.to}x`);
    const after = await d.client.state();
    let used = Number(after.account.totalInitialMargin), added = 0;
    for (const b of fix.brackets) {
      const room = Math.max(0, cfg.capNotional - exposureUsd(id, after.positions, after.orders, after.mids) - added);
      const byMargin = marginQty(balance, used, MAX_MARGIN_FRAC, fix.to, b.price, dec);
      const byCap = Math.floor((room / b.price) * tick + 1e-9) / tick, byEntry = Math.floor((MAX_ENTRY_NOTIONAL / b.price) * tick + 1e-9) / tick;
      const qty = Math.min(b.qty, byMargin, byCap, byEntry);
      if (qty < 1 / tick - 1e-12) throw new Error(`no size fits at ${fix.to}x (margin allows ${byMargin}, cap room ${byCap}): not re-placed`);
      const guard = leverageGuardError({ asset: id, side: b.side, ref: b.price, stop: b.stop, leverage: fix.to, marginMode }) ?? capError(id, exposureUsd(id, after.positions, after.orders, after.mids) + added, qty * b.price);
      if (guard) throw new Error(guard);
      const r = await d.client.bracket({ asset: id, side: b.side, quantity: qty, stop: b.stop, takeProfit: b.tp, entryPrice: b.price, note, upkeep: true });
      used += (qty * b.price) / fix.to; added += qty * b.price;
      const oid = r.orderIds[0];
      placed.add(b.entryId);
      d.journal(`${who} ${label}: re-placed ${b.side} ${qty}${qty < b.qty ? ` (cut from ${b.qty} to fit the margin / cap)` : ""} @ ${b.price} SL ${b.stop} TP ${b.tp} at ${fix.to}x, margin ~${Math.round((qty * b.price) / fix.to)}`);
      const plan = Object.values(be).find((p) => p.orderId === b.entryId);
      if (plan && oid) { d.breakeven!.dropOrder(b.entryId); d.breakeven!.add(planFromOrder({ orderId: oid, asset: b.asset, side: b.side, at: plan.at }, after.positions)); }
    }
    return { status: "ok" };
  } catch (e) {
    const why = `${who.toLowerCase()} on ${label} failed: ${(e as Error).message}`;
    const { notPlaced, emergency } = await afterTrouble(d, fix, placed, note);
    d.journal(`${who} FAILED: ${why}. Cancelled and NOT re-placed: ${bracketsText(notPlaced)}.${emergency.length ? ` ${emergency.join("; ")}.` : ""}`);
    d.fail(why.slice(0, 100));
    notify({ priority: "urgent", tags: ["rotating_light"], title: `${who} FAILED ${label}`, body: `${why}. ${emergency.join("; ")}${emergency.length ? ". " : ""}Not re-placed: ${notPlaced.length ? bracketsText(notPlaced) : "none"}` });
    return { status: "failed", why, notPlaced, emergency };
  }
}

export interface UpkeepDeps {
  client: Pick<DeskClient, "state" | "leverage" | "cancel" | "setLeverage" | "bracket" | "reduce">;
  /** The move_stop tool (its paused / dry / only-tighten guards apply). */
  moveStop: (a: { position_id: string; asset: string; position_side: string; quantity: number; trigger_price: number; reason: string }) => Promise<string>;
  dry: () => boolean;
  paused: () => boolean;
  journal: (line: string) => void;
  /** Shown in the heartbeat as degraded. */
  fail: (msg: string) => void;
  /** Wake the decider (a hard wake) about something the code cannot fix itself. */
  escalate?: (why: string) => void;
  breakeven?: BreakevenStore;
  now?: () => number;
}

const okLevs = (l: LeverageEntry[]) => l.filter(leverageOk);
/** A cancel that finds the order already gone (cancelled with its parent, filled, expired) is a success. */
// Only Propr's own not-found / already-done phrases: "cannot be cancelled" and the like are real failures.
export const GONE = /order_status_invalid|13092|\bnot[ _]found\b|no such order|unknown order|does not exist|already (?:been )?(?:cancell?ed|filled|closed|expired)|\b404\b/i;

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

  async function fixEntries(fix: EntryFix, st: State): Promise<boolean> {
    const label = labelOf(fix.asset);
    const desc = `UPKEEP ${label}: stop outside the liquidation buffer at ${fix.from}x: cancel [${bracketsText(fix.brackets)}], set leverage ${fix.to}x, re-place the same`;
    if (d.paused()) { d.journal(`PAUSED, not done: ${desc}`); return false; }
    if (d.dry()) { d.journal(`DRY would: ${desc}`); return false; }
    const r = await releverBrackets(d, fix, st, levs.find((l) => l.asset === fix.asset)?.marginMode ?? "isolated", `upkeep: stop outside the liquidation buffer at ${fix.from}x`, "UPKEEP", desc);
    if (r.status === "failed" || r.status === "aborted") d.escalate?.(releverHandover(r, fix.to));
    return r.status === "ok";
  }

  const noStop = new Map<string, number>(); // position id -> when it was first seen without a stop
  const escalated = new Set<string>(); // positions whose stop could not be tightened: the decider was woken once
  async function fixStop(fix: StopFix, mid: number | undefined): Promise<boolean> {
    const p = fix.position, label = labelOf(p.asset);
    const desc = `UPKEEP ${label} ${p.positionSide}: stop ${fix.from} is outside the liquidation buffer at ${fix.leverage}x: tighten it to ${fix.stop}`;
    if (d.paused()) { d.journal(`PAUSED, not done: ${desc}`); return false; }
    const blocked = mid === undefined ? null : triggerError(p.positionSide, "stop_market", fix.stop, mid);
    if (blocked) { // the price is already past the furthest allowed stop: a tighter stop would trigger at once
      const why = `${label} ${p.positionSide} stop ${fix.from} outside the liq buffer at ${fix.leverage}x, price ${mid} is past the furthest allowed stop ${fix.stop}: cannot tighten past price`;
      if (!escalated.has(p.positionId)) {
        escalated.add(p.positionId);
        d.journal(`UPKEEP ${why}: waking the decider`);
        d.fail(why.slice(0, 100));
        notify({ priority: "urgent", tags: ["rotating_light"], title: `${label} ${p.positionSide} stop outside the liquidation buffer`, body: why });
        d.escalate?.(why);
      }
      until.set(`stop:${p.positionId}`, now() + 60 * MIN); // not retried every 10 minutes
      return false;
    }
    try {
      const out = await d.moveStop({ position_id: p.positionId, asset: p.asset, position_side: p.positionSide, quantity: Number(p.quantity), trigger_price: fix.stop, reason: "upkeep: stop outside the liquidation buffer" });
      d.journal(out.startsWith("DRY_RUN") ? `DRY would: ${desc}` : desc);
      return !out.startsWith("DRY_RUN") && !out.startsWith("PAUSED");
    } catch (e) {
      const msg = `upkeep stop on ${label} failed: ${(e as Error).message}`;
      d.journal(`UPKEEP FAILED: ${msg}. The stop is still ${fix.from}, outside the liquidation buffer: act on it.`);
      d.fail(msg.slice(0, 100));
      notify({ priority: "urgent", tags: ["rotating_light"], title: `UPKEEP FAILED ${label} stop`, body: `${msg}. The stop is still ${fix.from}, outside the liquidation buffer` });
      return false;
    }
  }

  /** One pass over the cached positions and orders; returns the number of fixes made. */
  return async function run(cached: Book): Promise<number> {
    if (!cached.orders.length && !cached.positions.length) return 0;
    try {
      if (now() - levAt > LEV_REFRESH_MS) { levs = okLevs(await d.client.leverage()); levAt = now(); }
    } catch { /* the leverage is only needed for the buffer checks: a position without a stop is found without it */ }
    const first = planUpkeep(cached, levs);
    for (const id of [...noStop.keys()]) if (!first.unprotected.some((p) => p.positionId === id)) { noStop.delete(id); until.delete(`nostop:${id}`); } // protected again (or gone)
    if (!first.entries.length && !first.stops.length && !first.unprotected.length && !first.skips.length) return 0;
    if (![...first.unprotected.map((p) => `nostop:${p.positionId}`), ...first.entries.map((e) => `entry:${e.asset}`), ...first.stops.map((s) => `stop:${s.position.positionId}`), ...first.skips.map((s) => s.key)].some(due)) return 0;
    let fresh: State;
    try { fresh = await d.client.state(); } catch { return 0; } // decide on fresh data only
    try { levs = okLevs(await d.client.leverage()); levAt = now(); } catch { /* keep the last levels */ }
    const plan = planUpkeep(fresh, levs);
    let done = 0;
    for (const id of [...noStop.keys()]) if (!plan.unprotected.some((p) => p.positionId === id)) { noStop.delete(id); until.delete(`nostop:${id}`); } // protected again (or gone): losing it again wakes again
    for (const p of plan.unprotected) { // a position with no stop is a decider matter: seen on two polls at least NOSTOP_CONFIRM_MS apart (Propr may attach the legs a moment after a fill), then woken, again after 30 minutes if it stays so
      const k = `nostop:${p.positionId}`, first = noStop.get(p.positionId);
      if (first === undefined) { noStop.set(p.positionId, now()); continue; }
      if (now() - first < NOSTOP_CONFIRM_MS || !due(k)) continue;
      until.set(k, now() + 30 * MIN);
      const why = `${labelOf(p.asset)} ${p.positionSide} position ${p.quantity} has NO stop order: place one now (move_stop / reduce_position stop_market)`;
      d.journal(`UPKEEP ${why}: waking the decider; the pass itself takes no action${d.paused() ? " (paused)" : d.dry() ? " (dry run)" : ""}`);
      d.fail(why.slice(0, 100));
      notify({ priority: "urgent", tags: ["rotating_light"], title: `${labelOf(p.asset)} ${p.positionSide} has NO STOP`, body: `${why}. Mid ${fresh.mids[p.asset] ?? "-"}, uPnL ${p.unrealizedPnl}` });
      d.escalate?.(why);
    }
    for (const s of plan.skips) if (due(s.key)) { d.journal(s.text); hold(s.key); }
    let st = fresh;
    for (const [i, f0] of plan.entries.entries()) {
      const k = `entry:${f0.asset}`;
      if (!due(k)) continue;
      hold(k);
      if (i > 0) { // an earlier fix took time: decide this asset on a fresh read too
        try { st = await d.client.state(); levs = okLevs(await d.client.leverage()); levAt = now(); } catch { continue; }
      }
      const f = planUpkeep(st, levs).entries.find((e) => e.asset === f0.asset);
      if (f && (await fixEntries(f, st))) done++;
    }
    for (const id of [...escalated]) if (!plan.stops.some((s) => s.position.positionId === id)) escalated.delete(id); // fixed or gone: a later problem wakes again
    for (const f of plan.stops) { const k = `stop:${f.position.positionId}`; if (!due(k)) continue; hold(k); if (await fixStop(f, fresh.mids[f.position.asset])) done++; }
    if (done) levAt = -Infinity;
    return done;
  };
}
