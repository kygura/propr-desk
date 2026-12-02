import { readState, writeAtomic } from "./atomic.js";
import type { Outcome, Seen } from "./entries.js";
import type { BudgetInfo, EntryRecord } from "../../backend/src/schema.js";
import { dueSessions } from "./sessions.js";
import { dueRace } from "./race.js";
import { blackoutEvent, dueEvents, EVENT_WAKES_PER_DAY, mergeEvents, type EventRec, type ParsedEvent } from "./events.js";

/** USD per million tokens. Cache writes are the 5-minute TTL (1.25x input), reads 0.1x. Haiku 5.5 doubles-and-more above a 100K prompt. */
export const PRICES = {
  "claude-opus-5-5": { in: 4, out: 20, read: 0.2, write: 5 },
  "claude-sonnet-5-5": { in: 2, out: 10, read: 0.1, write: 2.5 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, read: 0.01, write: 0.125 },
} as const;
const HAIKU_LONG = { in: 0.5, out: 2.5, read: 0.05, write: 0.625 };
export const SEARCH_USD = 0.01; // per web search request
export type PricedModel = keyof typeof PRICES;

export interface Usage {
  input_tokens: number; output_tokens: number;
  cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null;
  server_tool_use?: { web_search_requests?: number } | null;
  /** The cache writes by lifetime: 1 hour writes cost 2x the input price, 5 minute writes 1.25x. */
  cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null;
}

/** What one API call cost, from its usage (output_tokens already includes thinking). */
export function callCost(model: PricedModel, u: Usage): number {
  const w = u.cache_creation_input_tokens ?? 0, r = u.cache_read_input_tokens ?? 0;
  const p = model === "claude-haiku-5-5" && u.input_tokens + w + r > 100_000 ? HAIKU_LONG : PRICES[model];
  const w1h = Math.min(w, u.cache_creation?.ephemeral_1h_input_tokens ?? 0); // priced at 2x input, the rest at the 5 minute write price
  return (u.input_tokens * p.in + u.output_tokens * p.out + r * p.read + (w - w1h) * p.write + w1h * 2 * p.in) / 1e6 + (u.server_tool_use?.web_search_requests ?? 0) * SEARCH_USD;
}

export type Mode = BudgetInfo["mode"];
/** ok below 80% of the cap, restricted from 80%, exhausted from 100%. */
export const budgetMode = (spent: number, cap: number): Mode => (spent >= cap ? "exhausted" : spent >= 0.8 * cap ? "restricted" : "ok");

export interface Ledger {
  day: string; usd: number; calls: number; screens: number; escalations: number;
  lastEscalationAt: number | null; // survives a restart, so a restart is not a reason to escalate
  news: { at: number; text: string } | null;
  pendingFlip: string | null; // "narrative flip: gold", consumed by the next evaluation
  events: EventRec[]; // scheduled catalysts from the news digest, with their T-90 / T+10 flags
  entriesToday: number; // entry orders placed this UTC day
  tunesToday: number; // wake-setting tunes by the agent this UTC day
  stopouts: Record<string, number>; // asset -> when its last stop-out was seen
  sessionsFired: Record<string, number>; // "<window>|<utc ms>|pre" -> when it woke the agent (kept for two days)
  entryLog: EntryRecord[]; // entries placed, newest last (the last 8 are kept)
  outcomes: Outcome[]; // closed positions, newest last (the last 10 are kept): the risk ladder's win / loss streaks
  seen: Seen[]; // positions as last seen (with their stops), to recognise how one ended
  rungs: Record<string, number>; // entry order id -> the risk-ladder rung it was placed at (pruned to the orders still resting): margin reclaim cancels the lower rungs first
  eventWakesToday: number; // event-driven hard wakes this UTC day (capped)
  volFiredAt: Record<string, number>; // asset -> when its last volatility wake was handled: survives a restart and midnight, so neither refires it
  corruptUntil: number | null; // the spend file was unreadable: treated as spent until this time (the next UTC midnight) or a user tick
}
const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
const fresh = (t: number, keep?: Pick<Ledger, "lastEscalationAt" | "news" | "pendingFlip" | "events" | "stopouts" | "sessionsFired" | "corruptUntil" | "seen" | "entryLog" | "outcomes" | "volFiredAt" | "rungs">): Ledger => ({ day: utcDay(t), usd: 0, calls: 0, screens: 0, escalations: 0, lastEscalationAt: keep?.lastEscalationAt ?? null, news: keep?.news ?? null, pendingFlip: keep?.pendingFlip ?? null, events: keep?.events ?? [], entriesToday: 0, tunesToday: 0, stopouts: keep?.stopouts ?? {}, sessionsFired: keep?.sessionsFired ?? {}, eventWakesToday: 0, volFiredAt: keep?.volFiredAt ?? {}, corruptUntil: keep?.corruptUntil ?? null, seen: keep?.seen ?? [], entryLog: keep?.entryLog ?? [], outcomes: keep?.outcomes ?? [], rungs: keep?.rungs ?? {} });

const RETRY_MS = 5 * 60_000;
const eventKey = (e: { t: number; name: string }, phase: "pre" | "post") => `event|${e.t}|${phase}|${e.name}`;
const nextMidnight = (t: number) => (Math.floor(t / 86_400_000) + 1) * 86_400_000;
const looksLikeLedger = (raw: unknown) => (raw && typeof raw === "object" && typeof (raw as Ledger).day === "string" && Number.isFinite((raw as Ledger).usd) ? (raw as Ledger) : null);

/**
 * Spend per UTC day, persisted atomically in `file`. Midnight UTC resets the counters, not the escalation/news memory. A spend file that cannot be read
 * is moved aside and the budget FAILS CLOSED: spent until the next UTC midnight (or a user tick, `recover()`), never silently reset to $0.
 */
export function createLedger(file: string | null, now: () => number = Date.now) {
  const read = readState(file, looksLikeLedger, now);
  let l: Ledger = { ...fresh(now()), ...(read.value ?? {}) };
  if (read.corrupt) l.corruptUntil = nextMidnight(now());
  const roll = () => { if (l.day !== utcDay(now())) l = fresh(now(), l); };
  const triedAt = new Map<string, number>(); // key -> when a moment was last handed out (in memory)
  const closed = () => l.corruptUntil !== null && now() < l.corruptUntil;
  const save = () => { try { if (file) writeAtomic(file, JSON.stringify(l)); } catch (e) { console.error("could not save spend:", (e as Error).message); } };
  if (read.corrupt) save(); // the fail-closed state must survive a restart too
  return {
    get state(): Readonly<Ledger> { roll(); return l; },
    mode(cap: number): Mode { roll(); return closed() ? "exhausted" : budgetMode(l.usd, cap); },
    /** The user asked for a tick while the spend file was unreadable: start counting again from zero. */
    recover() { if (l.corruptUntil !== null) { l.corruptUntil = null; l.usd = 0; save(); } },
    get corrupt() { return closed(); },
    /** Record one call's cost. `kind` counts screener calls separately; every call counts as spend. */
    add(usd: number, kind?: "screen") { roll(); l.usd += usd; l.calls++; if (kind === "screen") l.screens++; save(); },
    escalated() { roll(); l.escalations++; l.lastEscalationAt = now(); save(); },
    setNews(text: string, flip: string | null = null) { roll(); l.news = { at: now(), text }; if (flip) l.pendingFlip = flip; save(); },
    /** Merge the digest's EVENT lines into the known catalysts. */
    addEvents(parsed: ParsedEvent[]) { roll(); l.events = mergeEvents(l.events, parsed, now()); save(); },
    /**
     * Scheduled moments that have come and not been handled: events at T-90 / T+10 (at most EVENT_WAKES_PER_DAY a UTC day) and session windows. Nothing is marked
     * here: a moment stays pending until `markDone` says its tick completed. A moment that was handed out is not offered again for RETRY_MS (a dropped one is retried
     * after that, until it expires at T or T+60m).
     */
    peekDue(): { key: string; reason: string }[] {
      roll();
      const t = now();
      for (const k of Object.keys(l.sessionsFired)) if (t - l.sessionsFired[k]! > 2 * 86_400_000) delete l.sessionsFired[k];
      const fresh = (key: string) => (t - (triedAt.get(key) ?? -Infinity) >= RETRY_MS ? key : null);
      const events = l.eventWakesToday >= EVENT_WAKES_PER_DAY ? [] : dueEvents(l.events, t).flatMap((d) => { const key = fresh(eventKey(d.event, d.phase)); return key ? [{ key, reason: d.reason }] : []; });
      const sessions = dueSessions(t, new Set(Object.keys(l.sessionsFired))).flatMap((d) => { const key = fresh(d.key); return key ? [{ key, reason: d.reason }] : []; });
      const race = dueRace(t, new Set(Object.keys(l.sessionsFired))).flatMap((d) => { const key = fresh(d.key); return key ? [{ key, reason: d.reason }] : []; });
      const due = [...events, ...sessions, ...race];
      for (const d of due) triedAt.set(d.key, t);
      return due;
    },
    /** The tick that handled these moments completed: they will not wake the agent again. */
    markDone(keys: string[]) {
      roll();
      const t = now();
      for (const key of keys) {
        const ev = l.events.find((e) => key === eventKey(e, "pre") || key === eventKey(e, "post"));
        if (ev) { ev[key === eventKey(ev, "pre") ? "pre" : "post"] = true; l.eventWakesToday++; } else l.sessionsFired[key] = t;
        triedAt.delete(key);
      }
      if (keys.length) save();
    },
    upcoming(n = 5): EventRec[] { roll(); return l.events.filter((e) => e.t > now() - 15 * 60_000).slice(0, n); },
    blackout(): EventRec | null { roll(); return blackoutEvent(l.events, now()); },
    /** Take one of the day's entry slots in the same step as checking there is one (false = none left). */
    reserveEntry(max: number): boolean { roll(); if (l.entriesToday >= max) return false; l.entriesToday++; save(); return true; },
    /** Same for the agent's own wake tuning (max per UTC day). */
    reserveTune(max: number): boolean { roll(); if (l.tunesToday >= max) return false; l.tunesToday++; save(); return true; },
    releaseTune() { roll(); l.tunesToday = Math.max(0, l.tunesToday - 1); save(); },
    releaseEntry() { roll(); l.entriesToday = Math.max(0, l.entriesToday - 1); save(); },
    logEntry(e: EntryRecord) { roll(); l.entryLog = [...l.entryLog, e].slice(-8); save(); },
    recordOutcomes(os: Outcome[]) { if (!os.length) return; roll(); l.outcomes = [...l.outcomes, ...os].slice(-10); save(); },
    /** Keep the rung of each entry order just placed (every ladder rung, or the single entry). */
    recordRungs(ids: string[], rung: number) { if (!ids.length) return; roll(); for (const id of ids) l.rungs[id] = rung; save(); },
    rungOf(id: string): number | null { roll(); return l.rungs[id] ?? null; },
    /** Drop the rungs of orders that no longer rest (filled, cancelled), so the map cannot grow without bound. */
    pruneRungs(live: Iterable<string>) { roll(); const keep = new Set(live), dead = Object.keys(l.rungs).filter((id) => !keep.has(id)); if (!dead.length) return; for (const id of dead) delete l.rungs[id]; save(); },
    setSeen(seen: Seen[]) { roll(); l.seen = seen; save(); },
    /** The tick for this asset's volatility wake was handled: the debounce in vol.ts reads this. */
    markVol(asset: string) { roll(); l.volFiredAt[asset] = now(); save(); },
    recordStopout(asset: string) { roll(); l.stopouts[asset] = now(); save(); },
    clearFlip() { roll(); if (l.pendingFlip) { l.pendingFlip = null; save(); } },
    info(cap: number): BudgetInfo { roll(); return { day: l.day, spentUsd: Math.round(l.usd * 1e4) / 1e4, capUsd: cap, mode: closed() ? "exhausted" : budgetMode(l.usd, cap), screens: l.screens, escalations: l.escalations }; },
  };
}
export type LedgerHandle = ReturnType<typeof createLedger>;
