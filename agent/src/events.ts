import { ASSETS, type AssetId } from "../../backend/src/assets.js";

const MIN = 60_000, H = 3_600_000;
export const PRE_MIN = 90; // T-90: plan around the event
export const POST_MIN = 10; // T+10: react to it
export const BLACKOUT_BEFORE_MIN = 30; // no new entries from T-30 ...
export const BLACKOUT_AFTER_MIN = 15; // ... to T+15
export const HORIZON_H = 72;

export const MAX_EVENTS = 12; // stored
export const NAME_MAX = 80;
export const EVENT_WAKES_PER_DAY = 6; // event-driven hard wakes per UTC day
export const DROP_AFTER_MIN = 120; // an event is forgotten this long after it happened
export const SAME_EVENT_WITHIN_MIN = 30; // the same name this close in time is the same event (the latest time wins)

export interface EventRec { t: number; name: string; markets: string; pre: boolean; post: boolean }
export interface ParsedEvent { t: number; name: string; markets: string }

/** `EVENT: <UTC ISO time> - <name> - <markets>` lines (a trailing Z is optional, seconds too). Names are cut to NAME_MAX. Lines that do not parse are skipped. */
export function parseEvents(text: string): ParsedEvent[] {
  const out: ParsedEvent[] = [];
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^EVENT:\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?Z?)\s+-\s+(.+?)\s+-\s+(.+)$/i);
    if (!m) continue;
    const t = Date.parse(m[1]!.endsWith("Z") ? m[1]! : `${m[1]}Z`);
    if (Number.isFinite(t)) out.push({ t, name: m[2]!.trim().slice(0, NAME_MAX), markets: m[3]!.trim().slice(0, 100) });
  }
  return out;
}

const norm = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Merge freshly parsed events into the known ones. The same event is the same normalized name (lowercase letters and digits) within SAME_EVENT_WITHIN_MIN: it keeps
 * the latest time (a changed time resets its fired flags). Events older than DROP_AFTER_MIN or beyond 72h are dropped, and at most MAX_EVENTS (the nearest) are kept.
 */
export function mergeEvents(known: EventRec[], parsed: ParsedEvent[], now: number): EventRec[] {
  const list = known.map((e) => ({ ...e }));
  for (const p of parsed) {
    const same = list.find((e) => norm(e.name) === norm(p.name) && Math.abs(e.t - p.t) <= SAME_EVENT_WITHIN_MIN * MIN);
    if (!same) list.push({ ...p, pre: false, post: false });
    else if (same.t !== p.t) Object.assign(same, { ...p, pre: false, post: false });
    else same.markets = p.markets;
  }
  return list.filter((e) => e.t > now - DROP_AFTER_MIN * MIN && e.t <= now + HORIZON_H * H).sort((a, b) => a.t - b.t).slice(0, MAX_EVENTS);
}

/** An event that can anchor an "event" level for `asset`: within the next 72h or the last 2h, and about the asset's group (or all markets). */
export function eventForAsset(events: EventRec[], asset: AssetId, now: number): EventRec | null {
  return events.find((e) => e.t >= now - 2 * H && e.t <= now + HORIZON_H * H && eventMatches(e, asset)) ?? null;
}
/** The event is about the asset's group (or all markets). */
export const eventMatches = (e: Pick<EventRec, "markets">, asset: AssetId) => /\ball\b/i.test(e.markets) || e.markets.toLowerCase().includes(ASSETS[asset].group);

export interface DueEvent { event: EventRec; phase: "pre" | "post"; reason: string }

/** Events whose T-90 or T+10 moment has come and not been used yet (each fires once; the post phase is only valid for an hour after T). Pure: the caller marks them. */
export function dueEvents(events: EventRec[], now: number): DueEvent[] {
  const out: DueEvent[] = [];
  for (const e of events) {
    if (!e.pre && now >= e.t - PRE_MIN * MIN && now < e.t) out.push({ event: e, phase: "pre", reason: `event T-${PRE_MIN}: ${e.name} (${e.markets}) at ${iso(e.t)}` });
    if (!e.post && now >= e.t + POST_MIN * MIN && now < e.t + 60 * MIN) out.push({ event: e, phase: "post", reason: `event T+${POST_MIN}: ${e.name} (${e.markets}) was due ${iso(e.t)}` });
  }
  return out;
}

/** The event whose blackout covers `now` (T-30 to T+15), or null. */
export function blackoutEvent(events: EventRec[], now: number): EventRec | null {
  return events.find((e) => now >= e.t - BLACKOUT_BEFORE_MIN * MIN && now <= e.t + BLACKOUT_AFTER_MIN * MIN) ?? null;
}

export const iso = (t: number) => new Date(t).toISOString().slice(0, 16) + "Z";
export const eventLine = (e: EventRec, now: number) => {
  const mins = Math.round((e.t - now) / MIN);
  return `${iso(e.t)} ${e.name} (${e.markets}) ${mins >= 0 ? `in ${mins >= 120 ? `${Math.round(mins / 60)}h` : `${mins}m`}` : `${-mins}m ago`}`;
};
