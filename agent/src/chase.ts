import { ASSETS, labelOf, type AssetId } from "../../backend/src/assets.js";
import { leverageGuardError } from "../../backend/src/schema.js";
import type { DeskClient } from "../../client/src/index.js";
import { readState, writeAtomic } from "./atomic.js";
import { notify } from "./notify.js";
import { afterTrouble, bracketsText, cancelQuiet, type Bracket } from "./upkeep.js";

const MIN = 60_000;
/** A re-price only happens when the order is this far (relative) from the target. */
const REPRICE_EPS = 0.0001;

/** The bias the agent last journaled ("BIAS long|short|flat, ..."): the newest such line, or null. */
export function parseBias(journal: string): "long" | "short" | "flat" | null {
  const lines = journal.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i]!.match(/\bBIAS\s+(long|short|flat)\b/i);
    if (m) return m[1]!.toLowerCase() as "long" | "short" | "flat";
  }
  return null;
}

/**
 * The chase limit: at the mid, `slipPct` through it on the marketable side (a sell a little below, a buy a little above), under Hyperliquid's perp price rule: at most
 * `sig` (5) significant figures AND at most 6 - szDecimals decimals.
 */
export function chasePrice(side: "long" | "short", mid: number, slipPct: number, asset: string, sig = 5): number {
  return tickPx(mid * (1 + (side === "long" ? 1 : -1) * (slipPct / 100)), asset, sig);
}

/** A price on the market's tick: at most `sig` significant figures and at most 6 - szDecimals decimals. */
export function tickPx(px: number, asset: string, sig = 5): number {
  return Number(Number(px.toPrecision(sig)).toFixed(Math.max(0, 6 - (ASSETS[asset as AssetId]?.szDecimals ?? 3))));
}

/** An order error that is about the price (tick, precision): the retry rounds one significant figure coarser. */
const PRICE_ERROR = /price|tick|precision|decimal|increment/i;
export const MAX_REJECTIONS = 3;

/** `entryId` "" = the last place was rejected and nothing rests: the next poll places again at a fresh touch. */
export interface ChaseJob { id: string; asset: string; side: "long" | "short"; qty: number; stop: number; tp: number; leverage: number; firstPx: number; startedAt: number; entryId: string; px: number; rejections?: number; lastError?: string; sig?: number }
export interface ChaseStore { all(): ChaseJob[]; add(j: ChaseJob): void; remove(id: string): void }

/** Chases in flight, persisted in `file` (a restart keeps chasing or abandoning them). */
export function createChaseStore(file: string | null): ChaseStore {
  let jobs: ChaseJob[] = readState(file, (raw) => (Array.isArray(raw) ? (raw as ChaseJob[]) : null)).value ?? [];
  const save = () => { try { if (file) writeAtomic(file, JSON.stringify(jobs)); } catch (e) { console.error("could not save chases:", (e as Error).message); } };
  return { all: () => [...jobs], add(j) { jobs = [...jobs.filter((x) => x.id !== j.id), j]; save(); }, remove(id) { jobs = jobs.filter((x) => x.id !== id); save(); } };
}

export interface ChaseDeps {
  client: Pick<DeskClient, "state" | "cancel" | "bracket" | "reduce">;
  store: ChaseStore;
  cfg: () => { chaseMaxSlipPct: number; chaseMaxPct: number; chaseMaxMin: number };
  journal: (line: string) => void;
  /** Only for the unsafe case: a position without a stop that could not be fixed. */
  fail: (msg: string) => void;
  /** Hand the situation back to the decider (a hard, cap-exempt wake) with the full wake text. */
  escalate?: (why: string) => void;
  now?: () => number;
}

const bracketOf = (j: ChaseJob): Bracket => ({ asset: j.asset, side: j.side, qty: j.qty, price: j.px, stop: j.stop, tp: j.tp, entryId: j.entryId, legIds: [] });
const text = (j: ChaseJob) => `${labelOf(j.asset)} ${j.side} ${j.qty} SL ${j.stop} TP ${j.tp}`;

/** An emergency report that means a position is left without a stop (or could not be checked): the only chase outcome that is degraded and urgent. */
const unsafe = (emergency: string[]) => emergency.some((e) => /NO stop|could not re-read/.test(e));

/**
 * One pass over the chases in flight, every poll. Filled: done. Partly filled: stop chasing and leave the order and its stop / take-profit legs as they are. Otherwise end
 * (cancel, "CHASE ABANDONED") when price has run chaseMaxPct from the first chase price in the thesis direction or chaseMaxMin has passed, else re-price: cancel the entry, re-read the
 * account (a fill meanwhile stops the chase, with an emergency stop if Propr dropped the legs), and re-place the same bracket at the new touch. A rejected place is not the end:
 * it is retried on the next poll at a fresh touch (a price-like error rounds one significant figure coarser), up to MAX_REJECTIONS in a row. Every way a chase ends without a fill
 * (bounds, rejections, an error) hands back to the decider with a hard wake; only a position left without a stop is degraded and urgent.
 */
export function createChaser(d: ChaseDeps) {
  const now = () => d.now?.() ?? Date.now();
  /** The chase is over without a fill: tell the phone and wake the decider, which re-chases, re-anchors or stands down. */
  function end(j: ChaseJob, reason: string, lastError?: string) {
    const label = labelOf(j.asset);
    d.store.remove(j.id);
    d.journal(`CHASE ABANDONED ${text(j)}: ${reason}${lastError ? `; last error: ${lastError}` : ""}`);
    notify({ priority: "high", tags: ["no_entry"], title: `${label} ${j.side} chase ended`, body: `${reason}${lastError ? `; last error: ${lastError}` : ""}; the thesis entry is unfilled` });
    d.escalate?.(`chase ended (${reason}${lastError ? `, last error: ${lastError.slice(0, 80)}` : ""}): ${label} ${j.side}, thesis entry unfilled`);
  }
  /** A position or partial fill that may have lost its stop: urgent and degraded only if the emergency check could not fix it. */
  function filled(j: ChaseJob, r: { emergency: string[] }, what: string) {
    const label = labelOf(j.asset), bad = unsafe(r.emergency);
    d.journal(`CHASE PARTIAL FILL ${text(j)}: ${what}. ${r.emergency.join("; ") || "The position kept its stop."}`);
    if (bad) {
      d.fail(`chase on ${label}: a position has no stop`);
      notify({ priority: "urgent", tags: ["rotating_light"], title: `${label} ${j.side} chase left a position WITHOUT a stop`, body: r.emergency.join("; ") });
    } else notify({ priority: "high", tags: ["warning"], title: `${label} ${j.side} chase ${what}`, body: `${r.emergency.join("; ") || "stop and TP intact"}; stop ${j.stop}, TP ${j.tp}` });
  }
  /** Place the bracket at a fresh touch; a rejection is journaled and retried on the next poll, not terminal. */
  async function place(j: ChaseJob, mid: number): Promise<void> {
    const c = d.cfg(), id = j.asset as AssetId, sig = j.sig ?? 5, target = chasePrice(j.side, mid, c.chaseMaxSlipPct, j.asset, sig);
    const guard = leverageGuardError({ asset: id, side: j.side, ref: target, stop: j.stop, leverage: j.leverage, marginMode: "isolated" });
    if (guard) return end(j, `at ${target} the stop no longer fits the liquidation buffer (${guard})`);
    try {
      const r = await d.client.bracket({ asset: id, side: j.side, quantity: j.qty, stop: j.stop, takeProfit: j.tp, entryPrice: target, note: `chase ${j.side}`, upkeep: true });
      d.store.add({ ...j, entryId: r.orderIds[0] ?? "", px: target, rejections: 0, lastError: undefined });
      d.journal(`CHASE ${j.rejections ? "re-placed after a rejection" : "re-priced"} ${text(j)}: limit ${j.px} -> ${target} (mid ${mid})`);
    } catch (e) {
      const msg = (e as Error).message, n = (j.rejections ?? 0) + 1, priceLike = PRICE_ERROR.test(msg);
      if (!priceLike) return end(j, "the order was rejected for a reason other than its price", msg);
      if (n >= MAX_REJECTIONS) return end(j, `rejected ${n} times in a row`, msg);
      d.store.add({ ...j, entryId: "", rejections: n, lastError: msg, sig: Math.max(2, sig - 1) });
      d.journal(`CHASE order rejected (${n}/${MAX_REJECTIONS}) ${text(j)}: ${msg}; retrying at a fresh touch, one significant figure coarser`);
    }
  }
  async function one(j: ChaseJob): Promise<void> {
    const label = labelOf(j.asset), c = d.cfg(), note = `chase ${j.side}`;
    const st = await d.client.state();
    const entry = j.entryId ? st.orders.find((o) => o.orderId === j.entryId) : undefined, pos = st.positions.find((p) => p.asset === j.asset && p.positionSide === j.side);
    const mid = st.mids[j.asset];
    const ran = mid !== undefined && (j.side === "short" ? mid <= j.firstPx * (1 - c.chaseMaxPct / 100) : mid >= j.firstPx * (1 + c.chaseMaxPct / 100));
    const late = now() - j.startedAt >= c.chaseMaxMin * MIN;
    const over = ran ? `price ${mid} ran ${c.chaseMaxPct}% from the first chase price ${j.firstPx}` : late ? `${c.chaseMaxMin} minutes passed` : null;
    if (!j.entryId) { // nothing rests: the last place was rejected
      if (pos) { d.store.remove(j.id); d.journal(`CHASE ended ${text(j)}: a position appeared`); return; }
      if (over) return end(j, over, j.lastError);
      if (mid) await place(j, mid);
      return;
    }
    if (!entry) {
      d.store.remove(j.id);
      if (pos) { d.journal(`CHASE FILLED ${text(j)}: position ${pos.quantity} @ ${pos.entryPrice}`); notify({ priority: "high", tags: ["white_check_mark"], title: `${label} ${j.side} chase FILLED`, body: `qty ${pos.quantity} @ ${pos.entryPrice}, stop ${j.stop}, TP ${j.tp}, ${j.leverage}x` }); }
      else d.journal(`CHASE ended ${text(j)}: the entry is gone and no position appeared`);
      return;
    }
    if (entry.status === "partially_filled" || pos) {
      d.store.remove(j.id);
      d.journal(`CHASE PARTIAL FILL ${text(j)}: stopped chasing; the order and its stop / take-profit legs stay as they are`);
      notify({ priority: "high", tags: ["warning"], title: `${label} ${j.side} chase partly filled`, body: `stopped chasing; position ${pos?.quantity ?? "partial"} keeps its stop ${j.stop} and TP ${j.tp}` });
      return;
    }
    if (!mid) return;
    const target = chasePrice(j.side, mid, c.chaseMaxSlipPct, j.asset, j.sig ?? 5);
    if (!over && Math.abs(entry.price ? Number(entry.price) - target : 1) / target < REPRICE_EPS) return; // still at the touch
    // cancel (the legs go with the entry), then look: a fill meanwhile ends the chase and may leave the position bare
    await cancelQuiet(d.client, j.entryId, note);
    const after = await d.client.state();
    if (after.positions.some((p) => p.asset === j.asset && p.positionSide === j.side) || after.orders.some((o) => o.asset === j.asset && o.status === "partially_filled")) {
      d.store.remove(j.id);
      filled(j, await afterTrouble({ client: d.client as any, journal: d.journal, fail: d.fail }, { asset: j.asset, from: j.leverage, to: j.leverage, brackets: [bracketOf(j)] }, new Set(), note), "filled while re-pricing; stopped chasing");
      return;
    }
    if (over) return end(j, over);
    await place({ ...j, entryId: "" }, mid);
  }
  return async function run(): Promise<void> {
    for (const j of d.store.all()) {
      try { await one(j); } catch (e) {
        const msg = (e as Error).message;
        d.journal(`CHASE ERROR ${text(j)}: ${msg}`);
        // an error may have left the entry cancelled with a fill behind it: look once, and only an unfixable naked position is degraded and urgent
        const r = await afterTrouble({ client: d.client as any, journal: d.journal, fail: d.fail }, { asset: j.asset, from: j.leverage, to: j.leverage, brackets: [bracketOf(j)] }, new Set(), `chase ${j.side}`).catch(() => ({ emergency: ["could not re-read the account"] as string[], notPlaced: [] as Bracket[] }));
        if (r.emergency.length) filled(j, r, "error while chasing");
        end(j, "an error", msg);
      }
    }
  };
}
