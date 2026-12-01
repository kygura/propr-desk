const MIN = 60_000;
export const PRE_MIN = 90; // T-90: plan around the event
export const POST_MIN = 10; // T+10: react to it
export const BLACKOUT_BEFORE_MIN = 30; // no new entries from T-30 ...
export const BLACKOUT_AFTER_MIN = 15; // ... to T+15
export const HORIZON_H = 72;

export interface EventRec { t: number; name: string; markets: string; pre: boolean; post: boolean }
export interface ParsedEvent { t: number; name: string; markets: string }

/** `EVENT: <UTC ISO time> - <name> - <markets>` lines (a trailing Z is optional, seconds too). Lines that do not parse are skipped. */
export function parseEvents(text: string): ParsedEvent[] {
  const out: ParsedEvent[] = [];
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^EVENT:\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?Z?)\s+-\s+(.+?)\s+-\s+(.+)$/i);
    if (!m) continue;
    const t = Date.parse(m[1]!.endsWith("Z") ? m[1]! : `${m[1]}Z`);
    if (Number.isFinite(t)) out.push({ t, name: m[2]!.trim(), markets: m[3]!.trim() });
  }
  return out;
}

const key = (e: { t: number; name: string }) => `${e.name.toLowerCase().replace(/\s+/g, " ")}|${e.t}`;

/** Merge freshly parsed events into the known ones: deduped by name + time (an event keeps its fired flags), past ones (older than an hour) and those beyond 72h dropped. */
export function mergeEvents(known: EventRec[], parsed: ParsedEvent[], now: number): EventRec[] {
  const byKey = new Map(known.map((e) => [key(e), e]));
  for (const p of parsed) if (!byKey.has(key(p))) byKey.set(key(p), { ...p, pre: false, post: false });
  return [...byKey.values()].filter((e) => e.t > now - 60 * MIN && e.t <= now + HORIZON_H * 3_600_000).sort((a, b) => a.t - b.t);
}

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
