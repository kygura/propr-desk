import { ASSETS, isAsset, labelOf } from "../../backend/src/assets.js";
import { liquidationPrice, STOP_LIQ_SHARE } from "../../backend/src/limits.js";
import { capError, exposureUsd, leverageGuardError, liquidationStopError, maxChangeLeverage, triggerError } from "../../backend/src/schema.js";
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
    // Propr labels a bracket's exit legs by their own order side (a short's stop/TP come back positionSide "long"), so legs match on the order group, or on the opposite order side.
    const legs = orders.filter((x) => x.reduceOnly === true && x.asset === o.asset && (o.orderGroupId ? x.orderGroupId === o.orderGroupId : lonely && !x.orderGroupId && x.side !== o.side));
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
/** Lower an asset's leverage in place (the preferred fix): every stop on it ends up inside the buffer at `to`. */
export interface LeverFix { asset: string; from: number; to: number }
export interface UpkeepPlan { levers: LeverFix[]; entries: EntryFix[]; stops: StopFix[]; skips: { key: string; text: string }[] }

/**
 * Pure: what keeps the account inside the liquidation buffer. A resting entry whose stop fails it is cancelled and re-placed at a lower leverage (Propr changes leverage only while
 * no order rests, so there is no in-place change). An open position whose stop fails it first gets an attempt at a lower leverage (Propr's answer is not known: it may refuse), and
 * if that is refused its stop is tightened to the furthest passing price.
 */
export function planUpkeep(s: Book, levs: LeverageInfo[]): UpkeepPlan {
  const plan: UpkeepPlan = { levers: [], entries: [], stops: [], skips: [] };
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
    if (!lev || lev.marginMode !== "isolated" || stop === null || !(entry > 0) || liquidationStopError(p.positionSide, entry, stop, lev.leverage) === null) continue;
    plan.stops.push({ position: p, from: stop, stop: furthestStop(p.positionSide, entry, lev.leverage), leverage: lev.leverage });
    const inPlace = maxChangeLeverage(p.asset, s.positions, s.orders, lev.max);
    if (inPlace !== null && inPlace < lev.leverage && !plan.levers.some((l) => l.asset === p.asset)) plan.levers.push({ asset: p.asset, from: lev.leverage, to: inPlace });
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
async function cancelQuiet(client: Pick<DeskClient, "cancel">, id: string, note: string): Promise<void> {
  try {
    const r = await client.cancel({ orderId: id, note });
    const bad = r.failed?.find((f) => !GONE.test(f.error));
    if (bad) throw new Error(`cancel ${id} failed: ${bad.error}`);
  } catch (e) {
    if (!GONE.test((e as Error).message) && (e as { status?: number }).status !== 404) throw e;
  }
}

export interface ReleverDeps {
  client: Pick<DeskClient, "state" | "leverage" | "cancel" | "setLeverage" | "bracket">;
  journal: (line: string) => void;
  /** Shown in the heartbeat as degraded. */
  fail: (msg: string) => void;
  breakeven?: BreakevenStore;
}
export type ReleverResult = { status: "ok" } | { status: "refused" | "aborted" | "failed"; why: string };

/**
 * Change an asset's leverage under its resting entry brackets, as one code-driven sequence (Propr refuses the change while any order rests on the asset, and cancelling an
 * entry takes its stop and take-profit legs with it): check the guards the re-place will face (nothing is cancelled if they fail), cancel the entries, re-read the state and
 * ABORT if anything filled (the legs stay), cancel any leg left, set the leverage and read it back, then re-place every bracket identically, upkeep-flagged (structural
 * guards only), with the size cut to the margin and notional caps. The re-place is not a new entry. "failed" means orders were cancelled and not all re-placed: the caller must
 * hand the brackets to someone who can re-place them. The caller has already handled pause and dry run, and checked the liquidation buffer at the new leverage.
 */
export async function releverBrackets(d: ReleverDeps, fix: EntryFix, st: State, marginMode: string, note: string, who: string, desc: string): Promise<ReleverResult> {
  const label = labelOf(fix.asset), cfg = ASSETS[fix.asset as keyof typeof ASSETS];
  const dec = cfg.szDecimals, tick = 10 ** dec, balance = Number(st.account.balance), id = fix.asset as keyof typeof ASSETS;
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
  try {
    // 1. cancel the entries only, so a fill can no longer add to a position; the stop and take-profit legs stay until we know nothing filled (Propr drops them with the entry)
    for (const b of fix.brackets) await cancelQuiet(d.client, b.entryId, note);
    const mid = await d.client.state();
    if (mid.positions.some((p) => p.asset === fix.asset) || mid.orders.some((o) => o.asset === fix.asset && o.status === "partially_filled")) {
      const why = `${who.toLowerCase()} on ${label} aborted: an entry filled (partly) meanwhile`;
      d.journal(`${who} ABORTED ${label}: partial fill, stop and take-profit legs KEPT, leverage unchanged. A position exists: check its stop against the liquidation buffer.`);
      d.fail(why.slice(0, 100));
      return { status: "aborted", why };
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
      d.journal(`${who} ${label}: re-placed ${b.side} ${qty}${qty < b.qty ? ` (cut from ${b.qty} to fit the margin / cap)` : ""} @ ${b.price} SL ${b.stop} TP ${b.tp} at ${fix.to}x, margin ~${Math.round((qty * b.price) / fix.to)}`);
      const plan = Object.values(be).find((p) => p.orderId === b.entryId);
      if (plan && oid) { d.breakeven!.dropOrder(b.entryId); d.breakeven!.add(planFromOrder({ orderId: oid, asset: b.asset, side: b.side, at: plan.at }, after.positions)); }
    }
    return { status: "ok" };
  } catch (e) {
    const why = `${who.toLowerCase()} on ${label} failed: ${(e as Error).message}`;
    d.journal(`${who} FAILED: ${why}. The entries may be gone (flat is the safe state): check get_state and re-enter by hand if still wanted: ${bracketsText(fix.brackets)}.`);
    d.fail(why.slice(0, 100));
    return { status: "failed", why };
  }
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
  /** Wake the decider (a hard wake) about something the code cannot fix itself. */
  escalate?: (why: string) => void;
  breakeven?: BreakevenStore;
  now?: () => number;
}

const okLevs = (l: LeverageEntry[]) => l.filter(leverageOk);
/** A cancel that finds the order already gone (cancelled with its parent, filled, expired) is a success. */
const GONE = /order_status_invalid|13092|not.?found|already|cancell?ed|no such|does not exist|unknown order|filled|closed|expired|404/i;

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

  /** The preferred fix: lower the asset's leverage in place, leaving every order and stop where the agent put it. */
  async function fixLever(f: LeverFix): Promise<"done" | "failed" | "idle"> {
    const label = labelOf(f.asset), note = `upkeep: a stop is outside the liquidation buffer at ${f.from}x`;
    const desc = `UPKEEP ${label}: a stop is outside the liquidation buffer at ${f.from}x: lower the leverage to ${f.to}x in place`;
    if (d.paused()) { d.journal(`PAUSED, not done: ${desc}`); return "idle"; }
    if (d.dry()) { d.journal(`DRY would: ${desc}`); return "idle"; }
    try {
      await d.client.setLeverage({ asset: f.asset as keyof typeof ASSETS, leverage: f.to, note });
      const now = okLevs(await d.client.leverage()).find((l) => l.asset === f.asset);
      if (now?.leverage !== f.to) throw new Error(`the desk reports ${now?.leverage ?? "no"}x afterwards`);
      d.journal(`${desc}: done, ${f.from}x -> ${f.to}x`);
      return "done";
    } catch (e) {
      d.journal(`UPKEEP ${label}: could not lower the leverage to ${f.to}x in place (${(e as Error).message}): falling back to re-placing the entry / tightening the stop`);
      return "failed";
    }
  }

  async function fixEntries(fix: EntryFix, st: State): Promise<boolean> {
    const label = labelOf(fix.asset);
    const desc = `UPKEEP ${label}: stop outside the liquidation buffer at ${fix.from}x: cancel [${bracketsText(fix.brackets)}], set leverage ${fix.to}x, re-place the same`;
    if (d.paused()) { d.journal(`PAUSED, not done: ${desc}`); return false; }
    if (d.dry()) { d.journal(`DRY would: ${desc}`); return false; }
    const r = await releverBrackets(d, fix, st, levs.find((l) => l.asset === fix.asset)?.marginMode ?? "isolated", `upkeep: stop outside the liquidation buffer at ${fix.from}x`, "UPKEEP", desc);
    if (r.status === "failed") d.escalate?.(`${r.why}; re-place if still wanted: ${bracketsText(fix.brackets)} at <= ${fix.to}x`);
    return r.status === "ok";
  }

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
    if (!first.levers.length && !first.entries.length && !first.stops.length && !first.skips.length) return 0;
    if (![...first.levers.map((l) => `lever:${l.asset}`), ...first.entries.map((e) => `entry:${e.asset}`), ...first.stops.map((s) => `stop:${s.position.positionId}`), ...first.skips.map((s) => s.key)].some(due)) return 0;
    let fresh: State;
    try { fresh = await d.client.state(); levs = okLevs(await d.client.leverage()); levAt = now(); } catch { return 0; } // decide on fresh data only
    const plan = planUpkeep(fresh, levs);
    let done = 0;
    for (const s of plan.skips) if (due(s.key)) { d.journal(s.text); hold(s.key); }
    const settled = new Set<string>(); // assets handled in place (or only reported, in a dry run): no fallback
    for (const f of plan.levers) {
      const k = `lever:${f.asset}`;
      if (!due(k)) continue;
      hold(k);
      const r = await fixLever(f);
      if (r === "failed") continue;
      settled.add(f.asset);
      if (r === "done") { done++; hold(`entry:${f.asset}`); for (const p of fresh.positions.filter((x) => x.asset === f.asset)) hold(`stop:${p.positionId}`); }
    }
    let st = fresh;
    for (const [i, f0] of plan.entries.entries()) {
      const k = `entry:${f0.asset}`;
      if (settled.has(f0.asset) || !due(k)) continue;
      hold(k);
      if (i > 0) { // an earlier fix took time: decide this asset on a fresh read too
        try { st = await d.client.state(); levs = okLevs(await d.client.leverage()); levAt = now(); } catch { continue; }
      }
      const f = planUpkeep(st, levs).entries.find((e) => e.asset === f0.asset);
      if (f && (await fixEntries(f, st))) done++;
    }
    for (const id of [...escalated]) if (!plan.stops.some((s) => s.position.positionId === id)) escalated.delete(id); // fixed or gone: a later problem wakes again
    for (const f of plan.stops) { const k = `stop:${f.position.positionId}`; if (settled.has(f.position.asset) || !due(k)) continue; hold(k); if (await fixStop(f, fresh.mids[f.position.asset])) done++; }
    if (done) levAt = -Infinity;
    return done;
  };
}
