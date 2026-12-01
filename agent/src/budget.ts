import { readFileSync, writeFileSync } from "node:fs";
import type { BudgetInfo } from "../../backend/src/schema.js";
import { dueSessions } from "./sessions.js";
import { blackoutEvent, dueEvents, mergeEvents, type DueEvent, type EventRec, type ParsedEvent } from "./events.js";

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
}

/** What one API call cost, from its usage (output_tokens already includes thinking). */
export function callCost(model: PricedModel, u: Usage): number {
  const w = u.cache_creation_input_tokens ?? 0, r = u.cache_read_input_tokens ?? 0;
  const p = model === "claude-haiku-5-5" && u.input_tokens + w + r > 100_000 ? HAIKU_LONG : PRICES[model];
  return (u.input_tokens * p.in + u.output_tokens * p.out + r * p.read + w * p.write) / 1e6 + (u.server_tool_use?.web_search_requests ?? 0) * SEARCH_USD;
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
  stopouts: Record<string, number>; // asset -> when its last stop-out was seen
  sessionsFired: Record<string, number>; // "<window>|<utc ms>|pre" -> when it woke the agent (kept for two days)
}
const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
const fresh = (t: number, keep?: Pick<Ledger, "lastEscalationAt" | "news" | "pendingFlip" | "events" | "stopouts" | "sessionsFired">): Ledger => ({ day: utcDay(t), usd: 0, calls: 0, screens: 0, escalations: 0, lastEscalationAt: keep?.lastEscalationAt ?? null, news: keep?.news ?? null, pendingFlip: keep?.pendingFlip ?? null, events: keep?.events ?? [], entriesToday: 0, stopouts: keep?.stopouts ?? {}, sessionsFired: keep?.sessionsFired ?? {} });

/** Spend per UTC day, persisted in `file` (a bad or missing file starts empty). Midnight UTC resets the counters, not the escalation/news memory. */
export function createLedger(file: string | null, now: () => number = Date.now) {
  let l: Ledger;
  try { l = { ...fresh(now()), ...JSON.parse(readFileSync(file!, "utf8")) }; } catch { l = fresh(now()); }
  const roll = () => { if (l.day !== utcDay(now())) l = fresh(now(), l); };
  const save = () => { try { if (file) writeFileSync(file, JSON.stringify(l)); } catch (e) { console.error("could not save spend:", (e as Error).message); } };
  return {
    get state(): Readonly<Ledger> { roll(); return l; },
    mode(cap: number): Mode { roll(); return budgetMode(l.usd, cap); },
    /** Record one call's cost. `kind` counts screener calls separately; every call counts as spend. */
    add(usd: number, kind?: "screen") { roll(); l.usd += usd; l.calls++; if (kind === "screen") l.screens++; save(); },
    escalated() { roll(); l.escalations++; l.lastEscalationAt = now(); save(); },
    setNews(text: string, flip: string | null = null) { roll(); l.news = { at: now(), text }; if (flip) l.pendingFlip = flip; save(); },
    /** Merge the digest's EVENT lines into the known catalysts. */
    addEvents(parsed: ParsedEvent[]) { roll(); l.events = mergeEvents(l.events, parsed, now()); save(); },
    /** Events whose T-90 / T+10 has come: each is returned once and marked used. */
    consumeDue(): DueEvent[] {
      roll();
      const due = dueEvents(l.events, now());
      for (const d of due) d.event[d.phase] = true;
      if (due.length) save();
      return due;
    },
    /** Session windows whose T-pre / T+post moment has come: each is returned once and remembered. */
    consumeSessions(): { key: string; reason: string }[] {
      roll();
      const t = now();
      for (const k of Object.keys(l.sessionsFired)) if (t - l.sessionsFired[k]! > 2 * 86_400_000) delete l.sessionsFired[k];
      const due = dueSessions(t, new Set(Object.keys(l.sessionsFired)));
      for (const d of due) l.sessionsFired[d.key] = t;
      if (due.length) save();
      return due;
    },
    upcoming(n = 5): EventRec[] { roll(); return l.events.filter((e) => e.t > now() - 15 * 60_000).slice(0, n); },
    blackout(): EventRec | null { roll(); return blackoutEvent(l.events, now()); },
    recordEntry() { roll(); l.entriesToday++; save(); },
    recordStopout(asset: string) { roll(); l.stopouts[asset] = now(); save(); },
    clearFlip() { roll(); if (l.pendingFlip) { l.pendingFlip = null; save(); } },
    info(cap: number): BudgetInfo { roll(); return { day: l.day, spentUsd: Math.round(l.usd * 1e4) / 1e4, capUsd: cap, mode: budgetMode(l.usd, cap), screens: l.screens, escalations: l.escalations }; },
  };
}
export type LedgerHandle = ReturnType<typeof createLedger>;
