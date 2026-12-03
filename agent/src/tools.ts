import { appendFileSync, readFileSync } from "node:fs";
import { noteIssue, writeAtomic } from "./atomic.js";
import { z } from "zod";
import { ASSET_IDS, ASSET_LIST, ASSETS, isAsset, labelOf, type AssetId } from "../../backend/src/assets.js";
import { closedOnly, type Candle } from "../../backend/src/candles.js";
import { atr, atrStopError, entryGuardError, extremeError, looserStopError, levelError, limitEntryError, rrError, SWING_BARS, swingLevels, thesisPrices, type LevelSource } from "../../backend/src/guards.js";
import { factorsLine, FACTORS, marginQty, scoreEntry, scoreTag, sizeFraction, type Claims, type Confidence } from "./confidence.js";
import { breakevenError, currentStop, planFromOrder, planFromPosition, type BreakevenStore } from "./breakeven.js";
import { BLACKOUT_AFTER_MIN, BLACKOUT_BEFORE_MIN, eventForAsset, type EventRec } from "./events.js";
import { candleLines, fetchCandles } from "./context.js";
import { MAX_ENTRY_NOTIONAL, MAX_MARGIN_FRAC } from "./constants.js";
import type { Regime } from "./regime.js";
export { MAX_ENTRY_NOTIONAL, MAX_MARGIN_FRAC };
import { accountEquity } from "../../backend/src/account.js";
import { cancelGrounds, parseVerdict, reviewInput as cancelReviewInput, verifyGrounds, type CancelGrounds } from "./cancelcheck.js";
import { accountText } from "./screen.js";
import { chasePrice, parseBias, tickPx, type ChaseStore } from "./chase.js";
import { notify } from "./notify.js";
import { pickRung, type Band } from "./rung.js";
import { planReclaim } from "./reclaim.js";
import type { Outcome } from "./entries.js";
import type { RaceStanding } from "./race.js";
import { dutyKey, heldSide, JUDGMENT_CHECKS, VOL_CHECKS, type DutyRun } from "./vol.js";
import { thesisZones } from "./levels.js";
import { avgPrice, findLadders, ladderLine, MAX_ZONE_ATR, partialRungs, zoneError, ladderShape, ladderView, splitLadder, withLadderMates, type Distribution } from "./ladder.js";
import { afterTrouble, bracketsText, cancelQuiet, findBrackets, liqLines, maxLeverage, releverBrackets, releverHandover } from "./upkeep.js";
import { planTune, tuneSchema, TUNE_KEYS, TUNES_PER_DAY, type TuneCfg } from "./tune.js";
import { MAX_LEVERAGE } from "../../backend/src/limits.js";
import { bracketError, capError, exposureUsd, leverageError, leverageGuardError, leverageChangeError, liquidationStopError, maxChangeLeverage, qtyError, triggerError, type EntryRecord } from "../../backend/src/schema.js";
import { leverageOk, type DeskClient, type LeverageEntry, type MutationResult, type State } from "../../client/src/index.js";

const SEED_MS = 30_000;

/** What the entry rules need from the outside: the live settings, candles, the event blackout and the day's entry / stop-out record. Unset = the rules are not applied (tests). */
export interface EntryRules {
  cfg: () => { minEntryOffsetPct: number; levelTolerancePct: number; minStopAtr: number; minRR: number; maxNewEntriesPerDay: number; reentryCooldownMin: number; minConfidence: number; catalystHorizonH: number; /** a resting entry farther than this from the mid is stale: margin reclaim may take it whatever its rung. Unset = no distance rule */ maxEntryDistancePct?: number; confidenceSize: { 3: number; 4: number; 5: number }; riskLadder?: Band[]; quietEntries?: boolean; chaseMaxSlipPct?: number; targetLeverage?: number };
  /** The asset's activity regime now. Unset = no regime rule (tests). */
  regime?: (asset: AssetId) => Regime;
  candles?: (asset: string, interval: string, hours: number) => Promise<Candle[]>;
  now?: () => number;
  blackout: () => { name: string } | null;
  entriesToday: () => number;
  /** The agent's current journaled thesis bias (the last "BIAS long|short|flat" line): a chase must go with it. */
  bias?: () => "long" | "short" | "flat" | null;
  /** The known scheduled events: an "event" level must be anchored to one. */
  events: () => EventRec[];
  /** Take one of the day's entry slots, atomically with the check; false when none is left. Release it when the order was not placed. */
  reserveEntry: () => boolean;
  releaseEntry: () => void;
  lastStopoutAt: (asset: string) => number | null;
  /** The current news digest: a narrative claim must quote one of its NARRATIVE lines. */
  digest: () => string | null;
  /** An entry was placed: keep its score for the Agent tab and the TUI. */
  logEntry: (e: EntryRecord) => void;
  /** The risk-ladder rung of each resting entry (kept by code, as the desk keeps no note on an order): record the ones just placed, read one back. Unset = no margin reclaim. */
  rungs?: { of: (orderId: string) => number | null; record: (orderIds: string[], rung: number) => void };
  /** The closed positions, newest first (the risk ladder's win / loss streaks). Unset = no history. */
  recentOutcomes?: () => Outcome[];
  /** Where we stand in the race, from the cached board. Unset or null = no goal step. */
  standing?: () => RaceStanding | null;
}

export interface Ctx {
  client: DeskClient;
  dry: () => boolean; // re-read per call, so a desk switch applies mid-tick
  paused: () => boolean; // same, and a paused agent never sends an order
  journal: (line: string) => void;
  thesisFile: string;
  /** Where breakeven plans live (the wake loop acts on them). Unset = the breakeven options are refused. */
  breakeven?: BreakevenStore;
  rules?: EntryRules;
  /** Chases in flight (mode "chase" registers one; the wake loop re-prices it). Unset = no chase mode. */
  chase?: ChaseStore;
  /** Self-tuning of the wake settings (tune_wakes). Unset = the tool does not exist. */
  tune?: { cfg: () => TuneCfg; anyActive: () => boolean; used: () => number; reserve: () => boolean; release: () => void; apply: (patch: Partial<TuneCfg>) => Promise<void> };
  /** The duties of this tick (a volatility wake to enter, a T-90 event wake to plan): decline_required exists only with it (and `rules`), open_bracket records the entries on it. */
  duties?: DutyRun;
  /** A desk state fetched at the start of the tick: the first get_state reuses it (briefly, and never after a mutation). */
  seed?: State;
  /** The cancel reviewer: gets the text of a request to cancel a resting entry whose grounds code could not verify, returns the model's raw reply. Unset = unverified grounds are refused. */
  reviewCancel?: (input: string) => Promise<string>;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: z.ZodObject<any>;
  run: (input: any) => Promise<string>;
}

export function journalTo(file: string, dry: () => boolean) {
  return (line: string) => {
    const ts = new Date().toISOString().slice(0, 16).replace("T", " ");
    appendFileSync(file, `- ${ts}Z [agent${dry() ? " DRY" : ""}]: ${line}\n`);
  };
}

/** What the entry rules looked at, kept for the confidence score. */
interface Verified { now: number; closed4h: Candle[]; closed1d: Candle[]; thesisText: string }

/** The entry rules that need more than the order itself: the event blackout, the daily and re-entry limits, and (shared with the server) the limit / RR / ATR / extreme guard, then the level anchor. */
async function checkEntryRules(r: EntryRules, thesisFile: string, a: { asset: string; side: "long" | "short"; stop: number; take_profit: number; entry_price?: number; level?: number; level_source?: LevelSource; mode?: "level" | "chase" | "ladder"; /** a ladder: its nearest rung is `entry_price`; the farthest and the size-weighted average are judged too */ ladder?: { far: number; avg: number } }, mid: number): Promise<Verified> {
  const c = r.cfg(), now = r.now?.() ?? Date.now(), id = a.asset as AssetId;
  if (!c.quietEntries && r.regime?.(id) === "quiet") throw new Error(`${ASSETS[id].label} is in a quiet regime (no session window or scheduled event for it from 90 minutes before to its end): new entries are blocked there; manage existing positions, or place the limit at the next session's T-90 plan wake`);
  const ev = r.blackout();
  if (ev) throw new Error(`no new entries from ${BLACKOUT_BEFORE_MIN} minutes before to ${BLACKOUT_AFTER_MIN} minutes after ${ev.name}`);
  if (r.entriesToday() >= c.maxNewEntriesPerDay) throw new Error(`already ${r.entriesToday()} new entries today (max ${c.maxNewEntriesPerDay}): wait for tomorrow's UTC day`);
  const out = r.lastStopoutAt(id);
  if (out !== null && now - out < c.reentryCooldownMin * 60_000) throw new Error(`${ASSETS[id].label} stopped out ${Math.round((now - out) / 60_000)}m ago: no re-entry for ${c.reentryCooldownMin}m`);
  const chase = a.mode === "chase";
  if (chase) { // a chase goes WITH the thesis: the journaled bias is the authority
    const bias = r.bias?.() ?? null;
    if (bias !== a.side) throw new Error(`a chase must go with the current thesis bias: the journaled BIAS is ${bias ?? "missing"}, this order is ${a.side}. Journal your BIAS line first, or use mode "level"`);
    if (a.level_source === "event") throw new Error(`in a chase, level / level_source anchor the STOP and must be thesis, 4h or 1d`);
  } else {
    const lim = limitEntryError(a.side, a.entry_price, mid, c.minEntryOffsetPct);
    if (lim) throw new Error(lim);
  }
  if (a.level === undefined || !a.level_source) throw new Error("level and level_source are required");
  if (a.level_source === "event" && !eventForAsset(r.events(), id, now)) throw new Error(`level_source "event" needs a known scheduled event for ${ASSETS[id].group} within the next 72h or the last 2h: none is in the digest`);
  const get = r.candles ?? fetchCandles;
  let c5: Candle[], c4h: Candle[], c1d: Candle[];
  try {
    [c5, c4h, c1d] = await Promise.all([get(id, "5m", 2), get(id, "4h", 200), get(id, "1d", 720)]);
  } catch (e) {
    throw new Error(`cannot verify the entry: candles unavailable (${(e as Error).message})`);
  }
  // a chase skips the offset, non-marketable and 60-minute extreme rules, and keeps reward:risk and the ATR stop floor
  let thesisText = "";
  try { thesisText = readFileSync(thesisFile, "utf8"); } catch { /* no thesis file yet */ }
  if (!chase && !a.ladder) { // a ZONE of the thesis table is a ladder's job: one limit would commit the whole size to a single price in it
    const e = a.entry_price!, tol = (e * c.levelTolerancePct) / 100, atr4 = atr(closedOnly(c4h, "4h", now));
    const z = thesisZones(thesisText, id).find((z) => e >= z.lo - tol && e <= z.hi + tol);
    if (z) {
      const cap = atr4 === null ? Infinity : Math.floor(MAX_ZONE_ATR * atr4 * 0.999 * 100) / 100, wide = z.hi - z.lo > cap; // clipped, the suggestion is itself a valid ladder
      const [from, to] = a.side === "short" ? [z.lo, wide ? tickPx(z.lo + cap, id) : z.hi] : [z.hi, wide ? tickPx(z.hi - cap, id) : z.lo];
      throw new Error(`${ASSETS[id].label} entry ${e} sits in the thesis zone ${z.lo}-${z.hi}${z.label ? ` ("${z.label}")` : ""}: a zone is a range, not a price, and one limit commits the whole size to a single price in it. Resend as mode "ladder" with zone_from ${from}, zone_to ${to}${wide ? ` (the zone is ${+(z.hi - z.lo).toFixed(2)} wide, over ${MAX_ZONE_ATR} x the 4h ATR14 ${atr4!.toFixed(2)}, so this is its ${a.side === "short" ? "lower" : "upper"} ${cap} only)` : ""}, rungs 3 and the same stop, take_profit and level (single-price levels stay single limits)`);
    }
  }
  // a ladder: the offset, the anti-chase rule and reward:risk bind its nearest rung (the worst for reward:risk, as the desk's strict rules judge each rung), the stop floor its farthest (closest to the stop), and the zone may not be wider than MAX_ZONE_ATR 4h ATRs
  const lad = a.ladder;
  const guard = chase ? (rrError(a.entry_price!, a.stop, a.take_profit, c.minRR) ?? atrStopError(a.entry_price!, a.stop, atr(closedOnly(c4h, "4h", now)), c.minStopAtr))
    : lad ? (rrError(a.entry_price!, a.stop, a.take_profit, c.minRR) ?? atrStopError(lad.far, a.stop, atr(closedOnly(c4h, "4h", now)), c.minStopAtr) ?? zoneError(a.entry_price!, lad.far, atr(closedOnly(c4h, "4h", now))) ?? extremeError(a.side, a.entry_price!, c5.filter((k) => k.t >= now - 3_600_000)))
    : entryGuardError({ side: a.side, entry: a.entry_price, mid, stop: a.stop, tp: a.take_profit, cfg: c, now, candles5m: c5, candles4h: c4h });
  if (guard) throw new Error(guard);
  const lvl = levelError({
    entry: chase ? a.stop : lad ? Math.min(Math.max(a.level, Math.min(a.entry_price!, lad.far)), Math.max(a.entry_price!, lad.far)) : a.entry_price!, // a ladder's level may sit anywhere in its zone
    level: a.level, source: a.level_source, tolerancePct: c.levelTolerancePct, thesis: thesisPrices(thesisText),
    swings4h: swingLevels(closedOnly(c4h, "4h", now), SWING_BARS["4h"]), swings1d: swingLevels(closedOnly(c1d, "1d", now), SWING_BARS["1d"]),
  });
  if (lvl) throw new Error(lvl);
  return { now, closed4h: closedOnly(c4h, "4h", now), closed1d: closedOnly(c1d, "1d", now), thesisText };
}

function guardAsset(asset: string): void {
  if (!isAsset(asset)) throw new Error(`asset must be one of ${ASSET_IDS.join(", ")}`);
}

const asset = z.enum(ASSET_IDS).describe(ASSET_LIST.map((a) => `${a.id} (${a.label})`).join(", "));
const side = z.enum(["long", "short"]);
const reason = z.string().min(1).max(400).describe("one line explaining why, written to the journal and the order notification");
const price = (what: string) => z.number().positive().describe(what);

const fmt = (s: State) => {
  const a = s.account, { rest, ladders } = ladderView(s.orders); // a ladder's rungs (entries and legs) are one line
  return [
    `${accountText(a)} mids=${JSON.stringify(s.mids)}`,
    ...s.positions.map((p) => `POS ${p.asset} ${p.positionSide} qty=${p.quantity} entry=${p.entryPrice} liq=${p.liquidationPrice ?? "-"} upnl=${p.unrealizedPnl} id=${p.positionId}`),
    ...ladders.map((l) => ladderLine(l, s.positions)),
    ...rest.map((o) => `ORD ${o.asset} ${o.type} ${o.side}/${o.positionSide} ${o.status} qty=${o.quantity} px=${o.price ?? "-"} trig=${o.triggerPrice ?? "-"} id=${o.orderId}`),
  ].join("\n");
};

const mid = (s: State, a: string): number => {
  const m = s.mids[a];
  if (!Number.isFinite(m)) throw new Error("no live mid price available");
  return m!;
};

const summary = (r: MutationResult) =>
  JSON.stringify({ ok: r.ok, orderIds: r.orderIds, cancelled: r.cancelled, failed: r.failed, warning: r.warning });

export function makeTools({ client, dry, paused, journal, thesisFile, seed, breakeven, rules, tune, chase: chases, duties, reviewCancel }: Ctx): ToolSpec[] {
  const seededAt = Date.now();
  const takeSeed = () => { const s = seed && Date.now() - seededAt < SEED_MS ? seed : undefined; seed = undefined; return s; };
  // get_state shows leverage from a per-tick cache (makeTools runs per tick); open_bracket never trusts it and re-reads right before its guard.
  let levs: Promise<LeverageEntry[]> | undefined;
  const leverages = () => (levs ??= client.leverage().catch((e) => { levs = undefined; throw e; }));

  /** Every mutating tool funnels through here: pause and DRY_RUN log the intent and never touch the API. */
  async function mutate(desc: string, send: () => Promise<MutationResult>): Promise<string> {
    if (paused()) {
      journal(`PAUSED, not sent: ${desc}`);
      return `PAUSED: the operator paused the agent, nothing was sent. ${desc}`;
    }
    if (dry()) {
      journal(`DRY would: ${desc}`);
      return `DRY_RUN: not sent. ${desc}`;
    }
    seed = undefined;
    const r = await send();
    journal(desc);
    return summary(r);
  }

  /** A cancel of a resting entry that is refused: journaled, and the model is told the order stays. */
  function refuseCancel(tag: string, why: string): never {
    journal(`CANCEL REFUSED ${tag}: ${why}`.slice(0, 700));
    throw new Error(`cancel refused, the order stays: ${why}`);
  }
  const needGrounds = (tag: string, g: CancelGrounds | undefined): CancelGrounds => g ?? refuseCancel(tag, "grounds are required to cancel a resting entry: send grounds with kind invalidation_hit, stale_distance, higher_rung_setup, narrative_flip or other");

  /**
   * The gate on a model-called removal of resting entry orders (one order, a ladder's rungs, or open_bracket's replaces): the grounds must be verified by code, or judged valid by
   * the reviewer, else the cancel is refused and the order stays. A ladder is checked once, at its rung nearest the mid and the highest rung recorded among its orders.
   * A paused agent cancels nothing, so the gate stays out of its way (and calls no reviewer).
   */
  async function gateCancel(e: { asset: string; side: "long" | "short"; entries: { orderId: string; price: number }[] }, grounds: CancelGrounds | undefined, reason: string, s: State): Promise<void> {
    if (paused()) return;
    const m = s.mids[e.asset], mid = Number.isFinite(m) ? m : undefined;
    const near = [...e.entries].sort((x, y) => Math.abs(x.price - (mid ?? 0)) - Math.abs(y.price - (mid ?? 0)))[0]!;
    const tag = `${e.asset} ${e.side} @${near.price}`, g = needGrounds(tag, grounds);
    const recorded = e.entries.map((x) => rules?.rungs?.of(x.orderId) ?? null).filter((r): r is number => r !== null);
    let thesis = "";
    try { thesis = readFileSync(thesisFile, "utf8"); } catch { /* no thesis file yet */ }
    const order = { asset: e.asset, side: e.side, price: near.price, rung: recorded.length ? Math.max(...recorded) : null };
    const v = verifyGrounds(g, { order, mid, maxEntryDistancePct: rules?.cfg().maxEntryDistancePct, digest: rules?.digest() ?? null, thesis });
    if (v.verified) { journal(`CANCEL GROUNDS verified: ${g.kind} ${v.detail}`); return; }
    if (!reviewCancel) refuseCancel(tag, `the ${g.kind} grounds could not be verified (${v.detail}) and no reviewer is available`);
    let verdict: ReturnType<typeof parseVerdict>;
    try {
      verdict = parseVerdict(await reviewCancel(cancelReviewInput({ order, mid, grounds: g, detail: v.detail, reason, thesis, digest: rules?.digest() ?? null })));
    } catch (err) {
      return refuseCancel(tag, `the reviewer could not be reached (${(err as Error).message.slice(0, 120)}); the ${g.kind} grounds were not verified (${v.detail})`);
    }
    if (!verdict) refuseCancel(tag, `the reviewer's answer was unreadable; the ${g.kind} grounds were not verified (${v.detail})`);
    if (verdict.verdict !== "valid") refuseCancel(tag, `${verdict.objection || "the reviewer found the grounds too vague"} (${g.kind} grounds not verified: ${v.detail})`);
    journal(`CANCEL GROUNDS reviewed valid: ${g.kind} ${v.detail}${verdict.objection ? ` | ${verdict.objection}` : ""}`);
  }

  /** Why leverage cannot be changed on this asset right now, or null. A position's resting stop keeps Propr from changing it (13307), so with a position it is fixed; resting entries are re-placed only on an otherwise clear asset. */
  function releverBlock(assetId: AssetId, s: State): string | null {
    const label = ASSETS[assetId].label;
    if (s.positions.some((p) => p.asset === assetId)) return `${label}: leverage is fixed once a position is open (Propr rejects changes while its stop rests); manage it with the stop or size`;
    const brackets = findBrackets(s.orders).filter((b) => b.asset === assetId), ids = new Set(brackets.flatMap((b) => [b.entryId, ...b.legIds]));
    if (brackets.length && s.orders.some((o) => o.asset === assetId && !ids.has(o.orderId))) {
      return `${label} has resting entries and also other orders: Propr changes leverage only while no order rests on the asset, and re-placing the entries is only done on an otherwise clear asset. Cancel the other orders first (cancel_order), or leave the leverage`;
    }
    return null;
  }

  /**
   * Change an asset's leverage (up or down) given the state `s`. Propr refuses a change while any order rests on the asset and drops a bracket's legs when its entry is
   * cancelled, so with resting entry brackets this is one code-driven sequence (cancel, check nothing filled, set, verify, re-place identically; see releverBrackets). Without
   * them it is a plain change; with a position, Propr decides and its error is passed on. Never called without the liquidation-buffer check (leverageChangeError).
   */
  async function applyLeverage(assetId: AssetId, from: number, to: number, reason: string, s: State): Promise<string> {
    const label = ASSETS[assetId].label, desc = `SET LEVERAGE ${assetId} ${from}x -> ${to}x | ${reason}`;
    const brackets = findBrackets(s.orders).filter((b) => b.asset === assetId);
    if (!brackets.length) {
      const held = releverBlock(assetId, s);
      if (held) throw new Error(held);
      return mutate(desc, async () => { const r = await client.setLeverage({ asset: assetId, leverage: to, note: reason }); levs = undefined; return r; });
    }
    const blocked = releverBlock(assetId, s);
    if (blocked) throw new Error(blocked);
    const what = `cancel [${bracketsText(brackets)}], set ${to}x, re-place the same`;
    if (paused()) { journal(`PAUSED, not sent: ${desc}: ${what}`); return `PAUSED: the operator paused the agent, nothing was sent. ${desc}`; }
    if (dry()) { journal(`DRY would: ${desc}: ${what}`); return `DRY_RUN: not sent. ${desc}: ${what}`; }
    const r = await releverBrackets({ client, journal, fail: noteIssue, breakeven }, { asset: assetId, from, to, brackets }, s, "isolated", `leverage ${from}x -> ${to}x: ${reason}`.slice(0, 480), "RELEVER", `RELEVER ${label}: ${desc}: ${what}`);
    levs = undefined;
    if (r.status === "ok") return `ok: ${label} leverage ${from}x -> ${to}x; the ${brackets.length} resting entr${brackets.length > 1 ? "ies were" : "y was"} re-placed identically (${bracketsText(brackets)})`;
    if (r.status === "refused") throw new Error(`${r.why}: nothing was cancelled`);
    throw new Error(`${releverHandover(r, to)}. ${r.status === "aborted" ? "Leverage is unchanged and a position appeared: check get_state and its stop. " : ""}Re-place the ones you still want with open_bracket, at a leverage the stop allows`);
  }

  /**
   * Free margin for a higher-rung entry: cancel resting entries of a lower rung, with no recorded rung, or stale by distance when their rung is not higher (index entries are kept for a non-index one; never a position, its stop or take profit; see planReclaim).
   * Never throws: a cancel that fails is journaled and the entry sizes to whatever margin there is. Returns the state read after the cancels and a line for the tool result.
   * Dry run only journals what it would cancel; a paused agent does nothing.
   */
  async function reclaimMargin(s: State, need: number, rung: number, newAsset: string, side: "long" | "short", rules: EntryRules, levAll: LeverageEntry[], reason: string): Promise<{ s: State; txt: string }> {
    const leverageOf = (asset: string) => { const e = levAll.find((l) => l.asset === asset); return e && leverageOk(e) ? e.leverage : null; };
    const { groups } = planReclaim({ needMargin: need, rung, orders: s.orders.filter((o) => !chases?.all().some((j) => j.entryId === o.orderId)), mids: s.mids, leverageOf, rungOf: rules.rungs!.of, maxEntryDistancePct: rules.cfg().maxEntryDistancePct, newAsset, exclude: { asset: newAsset, side } });
    if (!groups.length || paused()) return { s, txt: "" };
    const line = (g: (typeof groups)[number]) => `${g.asset} ${g.side} ${g.orderIds.length} order(s) R${g.rung ?? "none"} ${+g.distPct.toFixed(2)}% from price, freed ~$${Math.round(g.margin)} for ${newAsset} R${rung}`;
    const text = (gs: typeof groups, head: string) => `\n${head} for this R${rung} entry (lower-rung or stale resting entries): ${gs.map((g) => `${g.asset} ${g.side} ${g.orderIds.length} order(s), ${g.why}, ~$${Math.round(g.margin)}`).join("; ")}`;
    if (dry()) { for (const g of groups) journal(`RECLAIM (dry) would cancel ${line(g)}`); return { s, txt: text(groups, "margin that would be reclaimed (dry run)") }; }
    const done: typeof groups = [];
    for (const g of groups) {
      let n = 0;
      try {
        for (const id of g.orderIds) { await cancelQuiet(client, id, `margin for a higher rung: ${reason}`.slice(0, 480)); breakeven?.dropOrder(id); n++; }
        done.push(g);
        journal(`RECLAIM cancel ${line(g)}`);
      } catch (e) {
        journal(`RECLAIM FAILED cancel ${g.asset} ${g.side}: ${n} of ${g.orderIds.length} order(s) cancelled, then: ${(e as Error).message}`);
      }
    }
    let fresh = s;
    try { fresh = await client.state(); } catch (e) { journal(`RECLAIM could not re-read the desk (${(e as Error).message}): sizing from the earlier state`); }
    for (const g of done) { // an entry that filled meanwhile lost its legs with the cancel of its mate: look, as the replace path does
      const moved = fresh.positions.some((p) => p.asset === g.asset && !s.positions.some((q) => q.positionId === p.positionId && q.quantity === p.quantity)) || fresh.orders.some((o) => o.asset === g.asset && o.status === "partially_filled" && !s.orders.some((x) => x.orderId === o.orderId && x.status === "partially_filled"));
      if (!moved) continue;
      const lev = leverageOf(g.asset) ?? 0, t = await afterTrouble({ client, journal, fail: noteIssue }, { asset: g.asset, from: lev, to: lev, brackets: findBrackets(s.orders).filter((b) => g.orderIds.includes(b.entryId)) }, new Set(), "reclaimed");
      journal(`RECLAIM ${g.asset}: an entry filled meanwhile. ${t.emergency.length ? t.emergency.join("; ") : "Its position still has a stop."}`);
    }
    return { s: fresh, txt: done.length ? text(done, "margin reclaimed") : "" };
  }

  return [
    {
      name: "get_state",
      description: "Account equity, free margin, margin used, live mid prices, open positions (with positionId) and working orders (with orderId).",
      inputSchema: z.object({}),
      run: async () => {
        const why = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 120);
        const got: { r?: LeverageEntry[] } = {};
        const levels = await leverages().then(
          (r) => (got.r = r).map((l) => (leverageOk(l) ? `LEV ${l.asset} ${l.leverage}x ${l.marginMode} max=${l.max}${l.proprLimit == null ? "" : ` propr_limit=${l.proprLimit}x (advisory only: the account really runs ${l.leverage}x)`}` : `LEV ${l.asset} unavailable: ${l.error}`)),
          (e) => ASSET_IDS.map((a) => `LEV ${a} unavailable: ${why(e)}`),
        );
        const st = takeSeed() ?? (await client.state());
        return [fmt(st), ...levels, ...(got.r ? liqLines(st, got.r) : [])].join("\n");
      },
    },
    {
      name: "get_candles",
      description: "OHLC candles from Hyperliquid, oldest first, as 'MM-DD HH:MM o h l c' lines (UTC, last 300).",
      inputSchema: z.object({
        asset,
        interval: z.enum(["5m", "1h", "4h", "1d"]).default("1h"),
        hours: z.number().int().min(1).max(2160).default(48).describe("lookback window in hours"),
      }),
      run: async ({ asset, interval = "1h", hours = 48 }) => {
        guardAsset(asset);
        return candleLines(await fetchCandles(asset, interval, hours));
      },
    },
    {
      name: "open_bracket",
      description: `Open a NEW position with attached stop-loss and take-profit (all three orders in one group). Quantity decimals: ${ASSET_LIST.map((a) => `${a.label} ${a.szDecimals}`).join(", ")}. mode "ladder" spreads the entry over a zone (zone_from / zone_to / rungs instead of entry_price): each rung is its own resting bracket sharing the one stop and take profit, and quantity is the TOTAL.`,
      inputSchema: z.object({
        asset, side,
        quantity: price("contracts (index units)"),
        stop: price("stop-loss trigger; must be on the losing side of entry"),
        take_profit: price("take-profit trigger; must be on the winning side of entry"),
        entry_price: z.number().positive().optional().describe("limit price; omit for a market order"),
        level: z.number().positive().describe("the price level this entry is anchored to; the limit must sit within the level tolerance of it"),
        level_source: z.enum(["thesis", "4h", "1d", "event"]).describe("where the level comes from: a price in the THESIS Levels table, a swing high/low of the last 20 closed 4h or 10 daily candles, or an event plan"),
        confidence: z.object({
          level: z.string().max(200).describe("evidence the level is real (a thesis level, or a swing touched twice); \"\" = not claimed"),
          catalyst: z.string().max(200).describe("the event or session window within the horizon; \"\" = none"),
          htf: z.string().max(200).describe("4h and 1d trend on the trade's side; \"\" = not claimed"),
          narrative: z.string().max(300).describe("a current NARRATIVE line of the digest, QUOTED VERBATIM, that supports the trade; \"\" = none"),
          rr: z.string().max(200).describe("reward:risk to the take profit; \"\" = not claimed"),
        }).describe("one short piece of evidence per factor; the code scores them (only the narrative depends on your quote)"),
        leverage: z.number().int().min(1).max(MAX_LEVERAGE).describe("REQUIRED: the whole leverage for this trade, 1 to the market's maximum. Choose it deliberately (it is a conviction tool); the stop must stay inside the liquidation buffer at it. Set before the entry fills; fixed once the asset has a position"),
        mode: z.enum(["level", "chase", "ladder"]).optional().describe("\"ladder\": rest 2-5 limits across a ZONE (zone_from, zone_to, rungs, distribution) with one shared stop and take profit beyond the far end; the thesis level must lie in the zone, sizing and every guard apply to the whole ladder. \"level\" (default): a limit resting at the level. \"chase\": get filled in the direction of the thesis now: only with the journaled BIAS on this side and a catalyst (session or event); level / level_source then anchor the STOP (thesis, 4h or 1d); the code places a limit at the touch and re-prices it every poll until filled or abandoned"),
        zone_from: z.number().positive().optional().describe("ladder only: one end of the zone"),
        zone_to: z.number().positive().optional().describe("ladder only: the other end of the zone"),
        rungs: z.number().int().min(2).max(5).optional().describe("ladder only: number of limit orders spread evenly over the zone (2 to 5)"),
        distribution: z.enum(["equal", "deeper"]).optional().describe("ladder only: \"deeper\" (default) puts more size at the better-priced end of the zone (away from the mid), \"equal\" splits it evenly"),
        replaces: z.string().optional().describe("optional: cancel your own resting entry on this asset and side first, in the same step (one entry slot): its entry price, or \"all\". An entry that is a rung of a ladder cancels the whole ladder's unfilled rungs"),
        grounds: cancelGrounds.optional().describe("REQUIRED when replaces is set (ignored otherwise): why the resting entry may be cancelled, as one typed object. {kind:\"invalidation_hit\", level} price traded through the level that invalidates the order's idea (a long is invalidated below it, a short above it); {kind:\"stale_distance\"} the order is farther from the mid than the stale-entry distance setting; {kind:\"higher_rung_setup\", asset, rung} the margin is needed for a better setup of that risk-ladder rung (1 to 5); {kind:\"narrative_flip\", quote} the digest's NARRATIVE line flipped against the order, quoted verbatim; {kind:\"other\", text} anything else. Code checks the first four; what it cannot verify goes to a reviewer that may refuse, and then the order stays"),
        breakeven_at: z.number().positive().optional().describe("optional: once the price crosses this (between entry and take profit) the stop is moved to the entry, by code, without waking you"),
        reason,
      }),
      run: async (a: { asset: string; side: "long" | "short"; quantity: number; stop: number; take_profit: number; entry_price?: number; level?: number; level_source?: LevelSource; confidence?: Claims; leverage?: number; mode?: "level" | "chase" | "ladder"; zone_from?: number; zone_to?: number; rungs?: number; distribution?: Distribution; replaces?: string; grounds?: CancelGrounds; breakeven_at?: number; reason: string }) => {
        guardAsset(a.asset);
        const bad = qtyError(a.asset as AssetId, a.quantity);
        if (bad) throw new Error(bad);
        let s = await client.state(); // re-read once if margin is reclaimed
        const chase = a.mode === "chase", ladder = a.mode === "ladder";
        if (ladder) {
          if (a.entry_price !== undefined) throw new Error("a ladder takes zone_from / zone_to / rungs, not entry_price");
          if (a.zone_from === undefined || a.zone_to === undefined || a.rungs === undefined) throw new Error("mode ladder needs zone_from, zone_to and rungs (2 to 5)");
        } else if (a.zone_from !== undefined || a.zone_to !== undefined || a.rungs !== undefined || a.distribution !== undefined) throw new Error("zone_from / zone_to / rungs / distribution belong to mode ladder only");
        const shape = ladder ? ladderShape({ asset: a.asset, side: a.side, from: a.zone_from!, to: a.zone_to!, rungs: a.rungs!, distribution: a.distribution ?? "deeper" }) : null;
        const refs = shape ? shape.px : null; // a ladder's rung prices, nearest the mid first
        if (chase && (!rules || !chases)) throw new Error("mode chase is not available here");
        if (chase && a.breakeven_at !== undefined) throw new Error("breakeven_at is not available in a chase (the entry order is re-priced): arm set_breakeven once it fills");
        const px = shape ? shape.avg : chase ? chasePrice(a.side, mid(s, a.asset), rules!.cfg().chaseMaxSlipPct ?? 0.05, a.asset) : (a.entry_price ?? mid(s, a.asset)); // a ladder is sized and scored at its size-weighted average
        const resting = findBrackets(s.orders);
        const old = a.replaces ? withLadderMates(resting, resting.filter((b) => b.asset === a.asset && b.side === a.side && (/^all/i.test(a.replaces!) || Math.abs(b.price - Number(a.replaces)) / b.price < 0.001))) : [];
        if (a.replaces && !old.length) throw new Error(`replaces: no resting ${a.side} entry on ${a.asset} matches "${a.replaces}"`);
        if (old.length && !paused()) needGrounds(`${a.asset} ${a.side} @${old[0]!.price}`, a.grounds); // before anything is cancelled or sized: replaces needs grounds
        const err = (refs ?? [px]).map((r) => bracketError(a.side, r, a.stop, a.take_profit)).find(Boolean); // every rung must sit between the stop and the take profit
        if (err) throw new Error(err);
        if (a.breakeven_at !== undefined) {
          if (!breakeven) throw new Error("breakeven_at is not available here");
          const be = breakevenError(a.side, refs?.[0] ?? px, a.breakeven_at); // a ladder's breakeven is judged from its first rung to fill
          if (be) throw new Error(be);
          if (a.side === "long" ? a.breakeven_at >= a.take_profit : a.breakeven_at <= a.take_profit) throw new Error("breakeven_at must be before the take profit");
        }
        const id = a.asset as AssetId;
        // nothing may rest beyond the stop of the position it adds to: it could only fill after that position is stopped out (the stop is the position's own, not a waiting entry's leg)
        const own = s.positions.find((p) => p.asset === a.asset && p.positionSide === a.side), ownStop = own ? currentStop(own, s.orders) : null;
        const beyond = ownStop === null ? undefined : (refs ?? [px]).find((r) => (a.side === "short" ? r >= ownStop : r <= ownStop));
        if (own && ownStop !== null && beyond !== undefined) throw new Error(`${ASSETS[id].label} already has a ${a.side} position (entry ${own.entryPrice}) with its stop at ${ownStop}: a ${a.side} entry at ${beyond} is ${a.side === "short" ? "above" : "below"} that stop and could only fill after the position is stopped out. Place it before the stop (or move the stop first), or skip it`);
        const verified = rules ? await checkEntryRules(rules, thesisFile, { ...a, entry_price: chase ? px : shape ? shape.px[0] : a.entry_price, ladder: shape ? { far: shape.px.at(-1)!, avg: shape.avg } : undefined }, mid(s, a.asset)) : null;
        const levAll = await client.leverage(), cfg = levAll.find((l) => l.asset === a.asset);
        if (!cfg || !leverageOk(cfg)) throw new Error(`no leverage known for ${a.asset}${cfg && !leverageOk(cfg) ? `: ${cfg.error}` : ""}`);
        // The agent chooses the leverage (the schema requires it; a direct caller without one gets the highest at which the stop passes).
        const label = ASSETS[id].label, max = ASSETS[id].maxLeverage;
        if (a.leverage !== undefined) { const bad = leverageError(a.leverage, id); if (bad) throw new Error(bad); }
        const perRung = (refs ?? [px]).map((r) => maxLeverage(a.side, r, a.stop, max)), best = perRung.includes(null) ? null : Math.min(...(perRung as number[])), held = maxChangeLeverage(a.asset, s.positions, s.orders, max); // the stops already on the asset must hold at the new leverage too
        const asked = a.leverage ?? (best === null ? undefined : Math.min(best, held ?? best));
        if (asked === undefined) throw new Error(`no leverage from 1x to ${max}x puts the stop ${a.stop} inside the liquidation buffer: ${liquidationStopError(a.side, refs?.[0] ?? px, a.stop, 1)}`);
        const hasPosition = s.positions.some((p) => p.asset === a.asset);
        const want = hasPosition ? cfg.leverage : asked; // leverage is fixed once a position is open: the current one, if the stop passes it
        const relever = want !== cfg.leverage;
        if (relever) {
          const hold = leverageChangeError(id, want, s.positions, s.orders) ?? releverBlock(id, s);
          if (hold) throw new Error(hold);
        }
        const lev = want;
        const guard = (refs ?? [px]).map((r) => leverageGuardError({ asset: id, side: a.side, ref: r, stop: a.stop, leverage: lev, marginMode: cfg.marginMode })).find(Boolean) ?? null; // the buffer is checked at every rung: the worst is the one farthest from the stop
        if (guard) throw new Error(`${guard}${hasPosition && asked !== lev ? ` (${label} has a position, so its leverage stays ${lev}x)` : ""}; ${best === null ? "no leverage fits this stop: move it" : `the highest leverage that passes for this stop is ${best}x`}`);
        // margin: what the resting brackets that get re-placed under the new leverage will need changes with it
        const gone = new Set(old.map((b) => b.entryId)); // the entries being replaced free their margin
        const usedOf = (st: State) => Number(st.account.totalInitialMargin) - old.reduce((x, b) => x + (b.qty * b.price) / cfg.leverage, 0) + (relever ? findBrackets(st.orders).filter((b) => b.asset === a.asset && !gone.has(b.entryId)) : []).reduce((x, b) => x + (b.qty * b.price) / lev - (b.qty * b.price) / cfg.leverage, 0);
        let used = usedOf(s);
        let reclaimTxt = "";
        // Confidence: scored in code, gates the entry and sizes it as a share of what the margin cap allows.
        let qty = a.quantity, conf: Confidence | null = null, sizeNote = "", rungTxt = "", rungTag = "";
        if (rules && verified) {
          const c = rules.cfg();
          conf = scoreEntry({
            asset: id, side: a.side, now: verified.now, entry: px, stop: a.stop, tp: a.take_profit, level: a.level!, tolerancePct: c.levelTolerancePct, horizonH: c.catalystHorizonH,
            claims: { level: "", catalyst: "", htf: "", narrative: "", rr: "", ...(a.confidence ?? {}) }, thesisText: verified.thesisText, closed4h: verified.closed4h, closed1d: verified.closed1d, events: rules.events(), digest: rules.digest(),
          });
          const lines = FACTORS.map((f) => `${f}: ${conf!.factors[f].ok ? "yes" : "NO"} (${conf!.factors[f].why})`).join("; ");
          if (chase && !conf.factors.catalyst.ok) throw new Error(`a chase needs a catalyst: ${conf.factors.catalyst.why}`);
          if (conf.score < c.minConfidence) throw new Error(`confidence ${conf.score}/5 is below the minimum ${c.minConfidence}: ${lines}`);
          const dec = ASSETS[id].szDecimals, d = 10 ** dec;
          // The risk ladder's rung is picked first: margin may be reclaimed for it before the entry is sized.
          const band = c.riskLadder, per = Math.abs(px - a.stop);
          let equity = accountEquity(s.account);
          const picked = band && per > 0 ? pickRung({ score: conf.score, factors: conf.factors, outcomes: rules.recentOutcomes?.() ?? [], standing: rules.standing?.() ?? null, equity, asset: id }) : null;
          const share = sizeFraction(conf.score, c.confidenceSize);
          if (band && picked && rules.rungs && share > 0) { // what the band's minimum needs (within the notional and market caps) against the free margin room: the shortfall is taken from lower-rung or stale resting entries
            const { min, max } = band[picked.rung - 1]!;
            const want = Math.ceil(((min / 100) * equity / per) * d - 1e-9) / d, most = Math.floor((((max / 100) * equity) / per) * d + 1e-9) / d;
            const room = Math.max(0, ASSETS[id].capNotional - exposureUsd(id, s.positions, s.orders, s.mids));
            const target = Math.min(want, Math.floor((MAX_ENTRY_NOTIONAL / px) * d + 1e-9) / d, Math.floor((room / px) * d + 1e-9) / d);
            const need = target >= 1 / d && most >= 1 / d ? (target * px) / lev / share - Math.max(0, MAX_MARGIN_FRAC * equity - used) : 0; // the size is a share of the margin room, so the room must be 1 / share bigger
            if (need > 0) {
              const r = await reclaimMargin(s, need, picked.rung, a.asset, a.side, rules, levAll, a.reason);
              s = r.s; used = usedOf(s); equity = accountEquity(s.account); reclaimTxt = r.txt;
            }
          }
          const allowed = Math.floor(marginQty(accountEquity(s.account), used, MAX_MARGIN_FRAC, lev, px, dec) * sizeFraction(conf.score, c.confidenceSize) * d + 1e-9) / d;
          if (allowed < 1 / d) throw new Error(`confidence ${conf.score}/5 allows no size: ${Math.round(sizeFraction(conf.score, c.confidenceSize) * 100)}% of the margin room is under one size tick (${lines})`);
          if (a.quantity > allowed) { qty = allowed; sizeNote = ` size cut from ${a.quantity} to ${allowed} (${Math.round(sizeFraction(conf.score, c.confidenceSize) * 100)}% of the margin-allowed size)`; }
          // The risk ladder: code picks the rung from the score, the streaks and the race; the order is raised to its band's min (never past what the margin, per-entry notional and market caps allow, so the raise itself never refuses the entry) and cut to its max.
          if (band && picked) {
            const { rung, steps } = picked;
            const { min, max } = band[rung - 1]!, notes: string[] = [];
            const want = Math.ceil(((min / 100) * equity / per) * d - 1e-9) / d;
            const room = Math.max(0, ASSETS[id].capNotional - exposureUsd(id, s.positions, s.orders, s.mids));
            const top = Math.min(allowed, Math.floor((MAX_ENTRY_NOTIONAL / px) * d + 1e-9) / d, Math.floor((room / px) * d + 1e-9) / d);
            const to = Math.min(want, top);
            if (to > qty) { notes.push(`raised from ${qty} to ${to} to risk at least ${min}% of equity${to < want ? `, capped at ${to} by the margin and notional limits` : ""}`); qty = to; }
            const most = Math.floor((((max / 100) * equity) / per) * d + 1e-9) / d;
            if (qty > most) {
              if (most < 1 / d) throw new Error(`rung R${rung} (${steps.join("; ")}) allows no size: ${max}% of equity is under one size tick at this stop distance`);
              notes.push(`cut from ${qty} to ${most} to risk at most ${max}% of equity`); qty = most;
            }
            rungTag = ` R${rung}`;
            rungTxt = `RUNG R${rung} of 5 (${steps.join("; ")}) risk ${min}-${max}% of equity | `;
            sizeNote += ` rung R${rung} of 5 (${steps.join("; ")}): risk band ${min}-${max}% of equity, size ${notes.length ? notes.join("; ") : `${qty} kept`}`;
          }
        }
        // A ladder: the sized total is split over the rungs; one that rounds to zero is dropped, and fewer than two left is no ladder.
        const split = shape ? splitLadder(shape, qty, ASSETS[id].szDecimals) : null;
        if (split && split.length < 2) throw new Error(`a total of ${qty} over ${a.rungs} rungs leaves ${split.length} rung of at least one size tick (${1 / 10 ** ASSETS[id].szDecimals}): use fewer rungs or a bigger quantity`);
        const notional = split ? split.reduce((x, r) => x + r.qty * r.px, 0) : qty * px;
        if (notional > MAX_ENTRY_NOTIONAL) throw new Error(`notional ${Math.round(notional)} exceeds cap ${MAX_ENTRY_NOTIONAL}`);
        const capErr = capError(id, exposureUsd(id, s.positions, s.orders, s.mids), notional); // the market's tournament cap covers everything already there
        if (capErr) throw new Error(capErr);
        const margin = used + notional / lev;
        if (margin > MAX_MARGIN_FRAC * accountEquity(s.account)) {
          throw new Error(`margin would be ${Math.round(margin)}, over ${MAX_MARGIN_FRAC * 100}% of equity (at ${lev}x leverage)`);
        }
        if (rules && !rules.reserveEntry()) throw new Error(`no entry slot left today (max ${rules.cfg().maxNewEntriesPerDay} new entries per UTC day)`); // check and take it in one step: two parallel calls cannot both pass
        let placed: MutationResult | undefined;
        let out: string;
        /**
         * All the rungs, nearest first, or none. A rung that fails may still have left orders on the desk: a rejected leg comes back as an error whose body lists the orders that were
         * accepted (entry, take profit ...), and a timeout or a reply without ids says nothing, so then the book is read and any new order that matches the rung is taken too. Everything
         * from this call is cancelled (an entry takes its legs along), then the book is checked for a position left without a stop. The error says exactly what is left.
         */
        async function placeRungs(rungs: { px: number; qty: number }[], note: string): Promise<MutationResult> {
          const ids: string[] = [];
          let last: MutationResult | undefined, at = 0;
          try {
            for (; at < rungs.length; at++) {
              const r = rungs[at]!;
              last = await client.bracket({ asset: a.asset as AssetId, side: a.side, quantity: r.qty, stop: a.stop, takeProfit: a.take_profit, entryPrice: r.px, note });
              if (!last.orderIds[0]) throw new Error("the desk returned no order id");
              ids.push(last.orderIds[0]);
            }
          } catch (e) {
            const bad = rungs[at]!, body = (e as { body?: { orderIds?: unknown } }).body?.orderIds;
            const known = Array.isArray(body) ? body.filter((x): x is string => typeof x === "string") : [];
            const stray = new Set<string>(known); // the failed rung's own orders
            let unverified = "";
            if (!known.length) { // nothing said which orders it left: look for them on the book
              try {
                const book = (await client.state()).orders, before = new Set(s.orders.map((o) => o.orderId)), open = a.side === "long" ? "buy" : "sell";
                const entries = book.filter((o) => !before.has(o.orderId) && !ids.includes(o.orderId) && o.asset === a.asset && o.reduceOnly !== true && o.type === "limit" && o.side === open && Math.abs(Number(o.price) - bad.px) < 1e-9 && Math.abs(Number(o.quantity) - bad.qty) < 1e-9);
                for (const o of entries) { stray.add(o.orderId); for (const l of book) if (l.orderGroupId && l.orderGroupId === o.orderGroupId && l.reduceOnly === true) stray.add(l.orderId); }
              } catch (c) { unverified = ` Could not read the book to look for the failed rung's orders (${(c as Error).message}): check get_state for any order at ${bad.px}.`; }
            }
            const lost: string[] = [], all = [...ids, ...stray];
            for (const oid of all) await cancelQuiet(client, oid, `ladder rolled back: ${a.reason}`.slice(0, 480)).catch((c) => lost.push(`${oid} (${(c as Error).message})`));
            const t = all.length ? await afterTrouble({ client, journal, fail: noteIssue }, { asset: a.asset, from: lev, to: lev, brackets: rungs.slice(0, at + 1).map((r, i) => ({ asset: a.asset, side: a.side, qty: r.qty, price: r.px, stop: a.stop, tp: a.take_profit, entryId: ids[i] ?? "", legIds: [] })) }, new Set(), "ladder rolled back") : { emergency: [] as string[] };
            const left = lost.length ? ` STILL RESTING, cancel them: ${lost.join("; ")}.` : unverified ? "" : " Nothing of this ladder is left resting.";
            const msg = `ladder rung ${at + 1} of ${rungs.length} at ${bad.px} failed: ${(e as Error).message}.${all.length ? ` Rolled back ${all.length - lost.length} of ${all.length} order(s) this call placed (${ids.length} rung(s)${stray.size ? ` and ${stray.size} order(s) of the failed rung` : ""}).` : ""}${left}${unverified}${t.emergency.length ? ` ${t.emergency.join("; ")}.` : ""} Check get_state.`;
            journal(`LADDER FAILED ${a.side} ${a.asset}: ${msg}`);
            throw new Error(msg);
          }
          return { ...last!, orderIds: ids };
        }
        try {
          let st2 = s;
          if (old.length) await gateCancel({ asset: a.asset, side: a.side, entries: old.map((b) => ({ orderId: b.entryId, price: b.price })) }, a.grounds, a.reason, s); // every other check has run: the grounds are judged last, before the cancel
          if (old.length && !paused() && !dry()) { // replace the stale entry: cancel it first (its legs go with it), and look before going on
            for (const b of old) await cancelQuiet(client, b.entryId, `replaced: ${a.reason}`.slice(0, 480));
            st2 = await client.state();
            const grew = st2.positions.some((p) => p.asset === a.asset && !s.positions.some((q) => q.positionId === p.positionId && q.quantity === p.quantity)); // a position that was already there (a ladder part-filled) is not a fill meanwhile
            if (grew || st2.orders.some((o) => o.asset === a.asset && o.status === "partially_filled")) {
              const t = await afterTrouble({ client, journal, fail: noteIssue }, { asset: a.asset, from: cfg.leverage, to: cfg.leverage, brackets: old }, new Set(), "replaced");
              throw new Error(`the entry being replaced filled meanwhile: nothing new placed. ${t.emergency.join("; ")} Check get_state and the position's stop`);
            }
            journal(`REPLACED ${a.side} ${a.asset} entry ${bracketsText(old)}`);
          }
          if (relever) { // the one live change before the entry itself: every check that can refuse has run, the slot is held
            const done = await applyLeverage(id, cfg.leverage, want, `for the entry: ${a.reason}`, st2);
            levs = undefined;
            if (!/^(PAUSED|DRY_RUN)/.test(done)) { // really changed: read it back before placing
              const now = (await client.leverage()).find((l) => l.asset === a.asset);
              if (!now || !leverageOk(now) || now.leverage !== want) throw new Error(`${label} leverage did not change to ${want}x (it reads ${now && leverageOk(now) ? now.leverage + "x" : "unknown"}): not placing`);
            }
          }
          const tag = conf ? `[${scoreTag(conf)}${rungTag}] ` : "";
          out = await mutate(
            `${chase ? "CHASE " : ladder ? "LADDER " : ""}OPEN ${a.side} ${a.asset} qty=${split ? split.reduce((x, r) => x + r.qty, 0) : qty} ${lev}x entry=${split ? `[${split.map((r) => `${r.px}x${r.qty}`).join(" ")}] avg ${+avgPrice(split).toFixed(4)}` : chase ? px : a.entry_price ?? "MKT"} SL=${a.stop} TP=${a.take_profit}${a.breakeven_at ? ` BE@${a.breakeven_at}` : ""} ${tag}${rungTxt}| ${a.reason}`,
            async () => (placed = split ? await placeRungs(split, `${tag}${a.reason}`.slice(0, 500)) : await client.bracket({ asset: a.asset as AssetId, side: a.side, quantity: qty, stop: a.stop, takeProfit: a.take_profit, entryPrice: chase ? px : a.entry_price, note: `${tag}${a.reason}`.slice(0, 500), ...(chase && { upkeep: true }) })), // a chase is marketable on purpose: structural guards only
          );
        } catch (e) {
          rules?.releaseEntry();
          throw e;
        }
        out += reclaimTxt;
        duties?.entered.add(a.asset); // placed, or paused / dry: the decider did decide to enter
        if (!placed) { rules?.releaseEntry(); return out; } // paused or dry: nothing was placed, the slot goes back
        const entryId = placed.orderIds[0]; // the bracket is entry, stop, take profit, in that order; a ladder lists its rung entries, nearest first
        if (chase && entryId) {
          chases!.add({ id: `${a.asset}|${a.side}|${Date.now()}`, asset: a.asset, side: a.side, qty, stop: a.stop, tp: a.take_profit, leverage: lev, firstPx: px, startedAt: rules!.now?.() ?? Date.now(), entryId, px });
          journal(`CHASE started ${a.side} ${a.asset} qty=${qty} limit ${px} SL ${a.stop} TP ${a.take_profit} ${lev}x`);
          notify({ priority: "high", tags: ["runner"], title: `${labelOf(a.asset)} ${a.side} chase started`, body: `qty ${qty} limit ${px}, stop ${a.stop}, TP ${a.take_profit}, ${lev}x` });
        }
        if (rungTag && rules?.rungs) rules.rungs.record(split ? placed.orderIds : entryId ? [entryId] : [], Number(rungTag.slice(2))); // every entry order placed keeps its rung: the reclaim reads it back
        if (conf && entryId) rules?.logEntry({ orderId: entryId, asset: a.asset, side: a.side, score: conf.score, factors: FACTORS.filter((f) => conf!.factors[f].ok).join(","), qty: split ? split.reduce((x, r) => x + r.qty, 0) : qty, leverage: lev, at: new Date().toISOString() });
        if (a.breakeven_at !== undefined) {
          if (entryId) breakeven!.add(planFromOrder({ orderId: entryId, asset: a.asset, side: a.side, at: a.breakeven_at }, s.positions));
          else journal(`BREAKEVEN not armed for ${a.asset}: the order response had no entry order id`);
        }
        if (split) out += `\nladder: ${split.length} rungs [${split.map((r) => `${r.px} x${r.qty}`).join(", ")}] avg ${+avgPrice(split).toFixed(4)}, one shared SL ${a.stop} TP ${a.take_profit}; cancel_order ladder=true on any rung cancels the unfilled ones`;
        return conf ? `${out}\nleverage ${lev}x${hasPosition && asked !== lev ? ` (fixed while ${label} has a position; ${asked}x was asked)` : ""}; confidence ${conf.score}/5 (${factorsLine(conf)});${sizeNote || ` size ${qty}`}` : out;
      },
    },
    ...(duties && rules ? [{
      name: "decline_required",
      description: `Answer a VOLATILITY or EVENT T-90 block without an entry or a plan: name the ONE check that blocks it. ${VOL_CHECKS.filter((c) => !JUDGMENT_CHECKS.includes(c)).join(", ")} are verified by code at this moment and a false claim is rejected (blackout is false before T-30 of an event); ${JUDGMENT_CHECKS.join(", ")} are your judgment, accepted and marked unverified. A reviewer reads unverified refusals.`,
      inputSchema: z.object({ trigger: z.enum(["vol", "event"]), asset, check: z.enum(VOL_CHECKS), detail: z.string().min(1).max(400).describe("the concrete blocker: the level, the number or the position it rests on") }),
      run: async (a: { trigger: "vol" | "event"; asset: string; check: (typeof VOL_CHECKS)[number]; detail: string }) => {
        guardAsset(a.asset);
        const duty = duties.duties.find((d) => d.trigger === a.trigger && d.asset === a.asset);
        if (!duty) throw new Error(`no ${a.trigger} duty for ${a.asset} in this tick (${duties.duties.map((d) => `${d.trigger} ${d.asset}`).join(", ")})`);
        const c = rules.cfg(), id = a.asset as AssetId, now = rules.now?.() ?? Date.now();
        const bias = rules.bias?.() ?? null, side = duty.dir ? (duty.dir === "up" ? "long" : "short") : bias === "long" || bias === "short" ? bias : null; // an event has no move: the thesis side, else any side
        let bad: string | null = null;
        if (a.check === "blackout") bad = rules.blackout() ? null : "no scheduled event blackout is active now";
        else if (a.check === "entry_limit_reached") bad = rules.entriesToday() >= c.maxNewEntriesPerDay ? null : `${rules.entriesToday()} of ${c.maxNewEntriesPerDay} entries used today`;
        else if (a.check === "reentry_cooldown") { const out = rules.lastStopoutAt(id); bad = out !== null && now - out < c.reentryCooldownMin * 60_000 ? null : `no stop-out of ${ASSETS[id].label} within the last ${c.reentryCooldownMin} min`; }
        else if (a.check === "quiet_regime") bad = !c.quietEntries && rules.regime?.(id) === "quiet" ? null : c.quietEntries ? "quiet entries are allowed in the settings" : `${ASSETS[id].label} is not in the quiet regime`;
        else if (a.check === "already_positioned" || a.check === "margin_full") {
          const s = await client.state();
          if (a.check === "already_positioned") bad = heldSide(s, id, side) ? null : `no ${side ?? ""} position or resting ${side ?? ""} entry on ${ASSETS[id].label}`.replace(/\s+/g, " ");
          else {
            const lev = Math.min(c.targetLeverage ?? MAX_LEVERAGE, ASSETS[id].maxLeverage);
            bad = marginQty(accountEquity(s.account), Number(s.account.totalInitialMargin), MAX_MARGIN_FRAC, lev, mid(s, id), ASSETS[id].szDecimals) > 0 ? `there is margin room for at least one size tick at ${lev}x` : null;
          }
        }
        if (bad) throw new Error(`${a.check} is not true: ${bad}. ${a.trigger === "vol" ? "Open an entry" : "Place the plan"}, or decline with the check that really blocks it`);
        const verified = !JUDGMENT_CHECKS.includes(a.check);
        duties.declined.set(dutyKey(a.trigger, a.asset), { check: a.check, detail: a.detail, verified });
        journal(`${a.trigger.toUpperCase()} DECLINED ${a.asset} ${a.check} (${verified ? "verified" : "unverified"}): ${a.detail}`);
        return `ok: declined ${a.asset} on ${a.check} (${verified ? "verified" : "unverified: a reviewer may reject it"})`;
      },
    }] : []),
    {
      name: "set_breakeven",
      description: "Arm a breakeven on an EXISTING position: once the price crosses `price` (above the entry for a long, below for a short) code moves the stop to the entry, without waking you. Replaces any earlier breakeven on that asset and side. A local plan, not an order.",
      inputSchema: z.object({ asset, price: price("price that triggers the move of the stop to the entry"), reason }),
      run: async (a: { asset: string; price: number; reason: string }) => {
        guardAsset(a.asset);
        if (!breakeven) throw new Error("set_breakeven is not available here");
        const s = await client.state();
        const p = s.positions.find((x) => x.asset === a.asset);
        if (!p) throw new Error(`${a.asset} has no open position: use breakeven_at on open_bracket`);
        const err = breakevenError(p.positionSide, Number(p.entryPrice), a.price, s.mids[a.asset]);
        if (err) throw new Error(err);
        breakeven.add(planFromPosition(p, a.price));
        journal(`BREAKEVEN armed ${a.asset} ${p.positionSide} at ${a.price} | ${a.reason}`);
        return `ok: the stop moves to ${p.entryPrice} once the price crosses ${a.price}`;
      },
    },
    {
      name: "set_leverage",
      description: `Change an asset's isolated leverage, up or down, BEFORE a position is open (1-${MAX_LEVERAGE}, whole numbers); it is fixed once a position exists. The stop of every resting entry on the asset must stay inside the liquidation buffer at the new leverage. Propr changes leverage only while no order rests on the asset: with resting entry brackets this cancels them (legs go with them), sets the leverage, verifies it and re-places them identically, in one sequence.`,
      inputSchema: z.object({ asset, leverage: z.number().int().min(1).max(MAX_LEVERAGE), reason }),
      run: async (a: { asset: string; leverage: number; reason: string }) => {
        guardAsset(a.asset);
        const bad = leverageError(a.leverage, a.asset as AssetId);
        if (bad) throw new Error(bad);
        const st = await client.state();
        const blocked = releverBlock(a.asset as AssetId, st);
        if (blocked) throw new Error(blocked);
        const hold = leverageChangeError(a.asset as AssetId, a.leverage, st.positions, st.orders); // fast local error; the desk checks again
        if (hold) throw new Error(hold);
        const was = (await client.leverage()).find((l) => l.asset === a.asset);
        if (!was || !leverageOk(was)) throw new Error(`no leverage known for ${a.asset}`);
        if (was.leverage === a.leverage) return `${a.asset} is already at ${a.leverage}x`;
        return applyLeverage(a.asset as AssetId, was.leverage, a.leverage, a.reason, st);
      },
    },
    {
      name: "reduce_position",
      description: "Reduce-only order on an EXISTING position: close/partial now (market), or a new stop / take-profit leg. To MOVE a stop prefer move_stop.",
      inputSchema: z.object({
        position_id: z.string().describe("positionId from get_state"),
        asset, position_side: side,
        quantity: price("contracts to close (<= position size)"),
        order_type: z.enum(["market", "stop_market", "take_profit_market"]),
        trigger_price: z.number().positive().optional().describe("required for stop_market / take_profit_market"),
        reason,
      }),
      run: async (a: { position_id: string; asset: string; position_side: "long" | "short"; quantity: number; order_type: "market" | "stop_market" | "take_profit_market"; trigger_price?: number; reason: string }) => {
        guardAsset(a.asset);
        const bad = qtyError(a.asset as AssetId, a.quantity);
        if (bad) throw new Error(bad);
        if (a.order_type !== "market") {
          if (!a.trigger_price) throw new Error("trigger_price required");
          const err = triggerError(a.position_side, a.order_type, a.trigger_price, mid(await client.state(), a.asset));
          if (err) throw new Error(err);
        }
        return mutate(
          `REDUCE ${a.order_type} ${a.asset} ${a.position_side} qty=${a.quantity} trig=${a.trigger_price ?? "-"} | ${a.reason}`,
          () => client.reduce({ positionId: a.position_id, asset: a.asset as AssetId, positionSide: a.position_side, quantity: a.quantity, type: a.order_type, triggerPrice: a.trigger_price, note: a.reason }),
        );
      },
    },
    {
      name: "move_stop",
      description: "Move the stop of an existing position: places the new stop, confirms it is working, then cancels the old stops for that asset and side.",
      inputSchema: z.object({
        position_id: z.string(), asset, position_side: side,
        quantity: price("the position size the stop protects"),
        trigger_price: price("new stop trigger; below the mid for longs, above for shorts"),
        reason,
      }),
      run: async (a: { position_id: string; asset: string; position_side: "long" | "short"; quantity: number; trigger_price: number; reason: string }) => {
        guardAsset(a.asset);
        const bad = qtyError(a.asset as AssetId, a.quantity);
        if (bad) throw new Error(bad);
        const st = await client.state();
        const err = triggerError(a.position_side, "stop_market", a.trigger_price, mid(st, a.asset));
        if (err) throw new Error(err);
        const loose = looserStopError(a.position_side, a.trigger_price, currentStop({ asset: a.asset, positionSide: a.position_side }, st.orders));
        if (loose) throw new Error(loose);
        return mutate(
          `MOVE STOP ${a.asset} ${a.position_side} to ${a.trigger_price} | ${a.reason}`,
          () => client.moveStop({ positionId: a.position_id, asset: a.asset as AssetId, positionSide: a.position_side, quantity: a.quantity, triggerPrice: a.trigger_price, note: a.reason }),
        );
      },
    },
    {
      name: "close_position",
      description: "Market-close a whole position; once filled, ITS leftover stop / take-profit orders are cancelled, and so is the remainder of a part-filled entry on that side. Entries that have not filled yet (a ladder's other rungs, a resting limit), with their legs, are NOT touched and can re-enter: cancel them with cancel_order (ladder=true for a ladder) if the thesis is spent.",
      inputSchema: z.object({ position_id: z.string(), asset, position_side: side, quantity: price("the full position size"), reason }),
      run: async (a: { position_id: string; asset: string; position_side: "long" | "short"; quantity: number; reason: string }) => {
        guardAsset(a.asset);
        const bad = qtyError(a.asset as AssetId, a.quantity);
        if (bad) throw new Error(bad);
        return mutate(
          `CLOSE ${a.asset} ${a.position_side} qty=${a.quantity} | ${a.reason}`,
          () => client.close({ positionId: a.position_id, asset: a.asset as AssetId, positionSide: a.position_side, quantity: a.quantity, note: a.reason }),
        );
      },
    },
    {
      name: "cancel_order",
      description: "Cancel a working order (e.g. a stale entry). Refused for a stop / take-profit leg while that asset has an open position: use move_stop to replace a stop. With ladder=true and the order_id of any rung of a LADDER line, every unfilled rung of that ladder is cancelled (their legs go with them). Cancelling a resting ENTRY needs typed grounds that code checks; grounds it cannot verify go to a reviewer that may refuse, and then the order stays.",
      inputSchema: z.object({
        order_id: z.string().describe("orderId from get_state"),
        ladder: z.boolean().optional().describe("cancel all the unfilled rungs of the ladder this order is a rung of"),
        grounds: cancelGrounds.describe("why the order may be cancelled, as one typed object. {kind:\"invalidation_hit\", level} price traded through the level that invalidates the order's idea (a long is invalidated below it, a short above it); {kind:\"stale_distance\"} the order is farther from the mid than the stale-entry distance setting; {kind:\"higher_rung_setup\", asset, rung} the margin is needed for a better setup of that risk-ladder rung (1 to 5); {kind:\"narrative_flip\", quote} the digest's NARRATIVE line flipped against the order, quoted verbatim; {kind:\"other\", text} anything else. Enforced for resting entry orders only; for a stop or take-profit leg with no open position (an orphan leg) send {kind:\"other\", text:\"orphan leg\"}"),
        reason,
      }),
      run: async (a: { order_id: string; ladder?: boolean; grounds?: CancelGrounds; reason: string }) => {
        // Cancelling the protection of an open position is a move_stop job: that places the new stop before dropping the old one.
        const s = await client.state();
        const o = s.orders.find((x) => x.orderId === a.order_id);
        if (o && (o.reduceOnly === true || /stop|take_profit/.test(o.type)) && s.positions.some((p) => p.asset === o.asset)) {
          throw new Error(`${o.asset} has an open position: refusing to cancel its ${o.type} leg. Use move_stop to replace a stop, or close_position`);
        }
        if (a.ladder) { // the rung entries only: Propr drops each one's stop and take profit with it, and they were never the position's
          const lad = findLadders(findBrackets(s.orders)).find((l) => l.rungs.some((r) => r.entryId === a.order_id));
          if (!lad) throw new Error(`${a.order_id} is not an unfilled rung of a ladder (a ladder is 2 or more resting entries of one asset and side with the same stop and take profit): cancel it on its own`);
          const part = partialRungs(s.orders, lad); // a part-filled rung still rests with its remainder: it goes too (findBrackets leaves it out)
          const ids = [...lad.rungs.map((r) => r.entryId), ...part.map((o) => o.orderId)], gone: string[] = [];
          await gateCancel({ asset: lad.asset, side: lad.side, entries: [...lad.rungs.map((r) => ({ orderId: r.entryId, price: r.price })), ...part.map((o) => ({ orderId: o.orderId, price: Number(o.price) }))].filter((x) => x.price > 0) }, a.grounds, a.reason, s);
          const out = await mutate(`CANCEL LADDER ${lad.side} ${lad.asset} ${lad.rungs.length} rungs [${lad.rungs.map((r) => r.price).join(", ")}]${part.length ? ` + ${part.length} part-filled` : ""} | ${a.reason}`, async () => {
            for (const id of ids) {
              try { await cancelQuiet(client, id, a.reason.slice(0, 480)); } catch (e) { throw new Error(`cancelled ${gone.length} of ${ids.length} rungs, then ${id} failed: ${(e as Error).message}`); }
              gone.push(id); breakeven?.dropOrder(id);
            }
            return { ok: true, orderIds: [], notify: "queued", cancelled: ids };
          });
          if (/^(PAUSED|DRY_RUN)/.test(out)) return out;
          // cancelling an entry takes its legs: a rung that had part-filled (or filled just now) leaves a position that may have no stop, so look, as the replace path does
          const brackets = [...lad.rungs, ...part.map((o) => ({ asset: o.asset, side: lad.side, qty: Number(o.quantity), price: Number(o.price), stop: lad.stop, tp: lad.tp, entryId: o.orderId, legIds: [] as string[] }))];
          const t = await afterTrouble({ client, journal, fail: noteIssue }, { asset: lad.asset, from: 0, to: 0, brackets }, new Set(), "ladder cancelled");
          return t.emergency.length ? `${out}\n${t.emergency.join("; ")}. Check get_state and the position's stop` : out;
        }
        if (o && o.reduceOnly !== true && !/stop|take_profit/.test(o.type)) { // a resting entry: an orphan stop / take-profit leg (no position) is not gated
          const px = Number(o.price), side = o.positionSide === "long" || o.positionSide === "short" ? o.positionSide : o.side === "buy" ? "long" : "short";
          await gateCancel({ asset: o.asset, side, entries: [{ orderId: o.orderId, price: px > 0 ? px : s.mids[o.asset] ?? 0 }] }, a.grounds, a.reason, s);
        }
        const out = await mutate(`CANCEL ${a.order_id} | ${a.reason}`, () => client.cancel({ orderId: a.order_id, note: a.reason }));
        if (!/^(PAUSED|DRY_RUN)/.test(out)) breakeven?.dropOrder(a.order_id); // a cancelled entry takes its breakeven plan with it
        return out;
      },
    },
    {
      name: "update_thesis",
      description: "Overwrite THESIS.md (your living bias + levels, under ~60 lines) when tape or news invalidates or sharpens it. Send the FULL new markdown, not a diff. THESIS.md keeps three sections, \"## Indices\", \"## Gold\" and \"## Oil\", and each update keeps all three.",
      inputSchema: z.object({ thesis_markdown: z.string().min(1).max(8000), reason }),
      run: async ({ thesis_markdown, reason }: { thesis_markdown: string; reason: string }) => {
        writeAtomic(thesisFile, thesis_markdown.trimEnd() + "\n"); // local file, not an order: allowed under DRY_RUN
        journal(`THESIS UPDATE: ${reason}`);
        return "ok";
      },
    },
    ...(tune ? [{
      name: "tune_wakes",
      description: `Fine-tune how easily the agent is woken (during an active session or event only, at most ${TUNES_PER_DAY} calls per UTC day, each setting hard-bounded). Settable: ${TUNE_KEYS.join(", ")}. Raise thresholds when wakes are noise, lower them when moves or level approaches were missed. It cannot touch risk, entry, budget, leverage or model settings.`,
      inputSchema: tuneSchema.strict(),
      run: async (a: unknown) => {
        if (paused()) { journal("PAUSED, not tuned"); return "PAUSED: the operator paused the agent, nothing was changed."; }
        const { patch, line } = planTune(a, tune.cfg(), { usedToday: tune.used(), anyActive: tune.anyActive() });
        if (dry()) { journal(`DRY would tune wakes: ${line}`); return `DRY_RUN: not applied. ${line}`; }
        if (!tune.reserve()) throw new Error(`already tuned ${TUNES_PER_DAY} times today (max ${TUNES_PER_DAY} per UTC day)`);
        try { await tune.apply(patch); } catch (e) { tune.release(); throw new Error(`could not save the settings: ${(e as Error).message}`); }
        journal(`TUNE WAKES: ${line}`);
        return `ok: ${line}`;
      },
    }] : []),
    {
      name: "write_journal",
      description: "Append your one-line tick summary (thesis status, what you did or why you held) to the journal.",
      inputSchema: z.object({ note: z.string().min(1).max(1000) }),
      run: async ({ note }: { note: string }) => {
        journal(note);
        return "ok";
      },
    },
  ];
}
