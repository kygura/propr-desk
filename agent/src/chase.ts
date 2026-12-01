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

/** The chase limit: at the mid, `slipPct` through it on the marketable side (a sell a little below, a buy a little above), to 5 significant figures (a perp price tick). */
export const chasePrice = (side: "long" | "short", mid: number, slipPct: number) => Number((mid * (1 + (side === "long" ? 1 : -1) * (slipPct / 100))).toPrecision(5));

export interface ChaseJob { id: string; asset: string; side: "long" | "short"; qty: number; stop: number; tp: number; leverage: number; firstPx: number; startedAt: number; entryId: string; px: number }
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
  fail: (msg: string) => void;
  now?: () => number;
}

const bracketOf = (j: ChaseJob): Bracket => ({ asset: j.asset, side: j.side, qty: j.qty, price: j.px, stop: j.stop, tp: j.tp, entryId: j.entryId, legIds: [] });
const text = (j: ChaseJob) => `${labelOf(j.asset)} ${j.side} ${j.qty} SL ${j.stop} TP ${j.tp}`;

/**
 * One pass over the chases in flight, every poll. Filled: done. Partly filled: stop chasing and leave the order and its stop / take-profit legs as they are. Otherwise abandon
 * (cancel, "CHASE ABANDONED") when price has run chaseMaxPct from the first chase price in the thesis direction or chaseMaxMin has passed, else re-price: cancel the entry, re-read the
 * account (a fill meanwhile stops the chase, with an emergency stop if Propr dropped the legs), and re-place the same bracket at the new touch. The re-place is upkeep-flagged (structural guards only).
 */
export function createChaser(d: ChaseDeps) {
  const now = () => d.now?.() ?? Date.now();
  async function one(j: ChaseJob): Promise<void> {
    const label = labelOf(j.asset), id = j.asset as AssetId, c = d.cfg(), note = `chase ${j.side}`;
    const st = await d.client.state();
    const entry = st.orders.find((o) => o.orderId === j.entryId), pos = st.positions.find((p) => p.asset === j.asset && p.positionSide === j.side);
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
    const mid = st.mids[j.asset];
    if (!mid) return;
    const ran = j.side === "short" ? mid <= j.firstPx * (1 - c.chaseMaxPct / 100) : mid >= j.firstPx * (1 + c.chaseMaxPct / 100);
    const late = now() - j.startedAt >= c.chaseMaxMin * MIN;
    const target = chasePrice(j.side, mid, c.chaseMaxSlipPct);
    const guard = leverageGuardError({ asset: id, side: j.side, ref: target, stop: j.stop, leverage: j.leverage, marginMode: "isolated" });
    const why = ran ? `price ${mid} ran ${c.chaseMaxPct}% from the first chase price ${j.firstPx}` : late ? `${c.chaseMaxMin} minutes passed` : guard ? `at ${target} the stop no longer fits the liquidation buffer (${guard})` : null;
    if (!why && Math.abs(entry.price ? Number(entry.price) - target : 1) / target < REPRICE_EPS) return; // still at the touch
    // cancel (the legs go with the entry), then look: a fill meanwhile ends the chase and may leave the position bare
    await cancelQuiet(d.client, j.entryId, note);
    const now2 = await d.client.state();
    if (now2.positions.some((p) => p.asset === j.asset && p.positionSide === j.side) || now2.orders.some((o) => o.asset === j.asset && o.status === "partially_filled")) {
      d.store.remove(j.id);
      const r = await afterTrouble({ client: d.client as any, journal: d.journal, fail: d.fail }, { asset: j.asset, from: j.leverage, to: j.leverage, brackets: [bracketOf(j)] }, new Set(), note);
      d.journal(`CHASE PARTIAL FILL ${text(j)}: filled while re-pricing; stopped chasing. ${r.emergency.join("; ") || "The position kept its stop."}`);
      notify({ priority: "high", tags: ["warning"], title: `${label} ${j.side} chase filled while re-pricing`, body: `${r.emergency.join("; ") || "stop and TP intact"}; stop ${j.stop}, TP ${j.tp}` });
      return;
    }
    if (why) {
      d.store.remove(j.id);
      d.journal(`CHASE ABANDONED ${text(j)}: ${why}`);
      notify({ priority: "high", tags: ["no_entry"], title: `${label} ${j.side} chase ABANDONED`, body: `${why}; mid ${mid}` });
      return;
    }
    const r = await d.client.bracket({ asset: id, side: j.side, quantity: j.qty, stop: j.stop, takeProfit: j.tp, entryPrice: target, note, upkeep: true });
    d.store.add({ ...j, entryId: r.orderIds[0] ?? j.entryId, px: target });
    d.journal(`CHASE re-priced ${text(j)}: limit ${j.px} -> ${target} (mid ${mid})`);
  }
  return async function run(): Promise<void> {
    for (const j of d.store.all()) {
      try { await one(j); } catch (e) {
        d.store.remove(j.id);
        const msg = `chase on ${labelOf(j.asset)} failed: ${(e as Error).message}`;
        d.journal(`CHASE FAILED ${text(j)}: ${msg}. The entry may be gone: ${bracketsText([bracketOf(j)])}`);
        d.fail(msg.slice(0, 100));
        notify({ priority: "urgent", tags: ["rotating_light"], title: `${labelOf(j.asset)} chase FAILED`, body: msg });
      }
    }
  };
}
