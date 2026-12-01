import { ASSETS, type AssetId } from "../../backend/src/assets.js";

const MIN = 60_000, DAY = 86_400_000;
export type Tz = "America/New_York" | "Europe/London" | "Asia/Tokyo";

export interface SessionWindow {
  id: string;
  name: string;
  tz: Tz;
  /** Local wall-clock time, Monday to Friday (local weekday). Exchange holidays are not modelled. */
  time: string;
  /** The markets it moves (all five when omitted). */
  markets?: AssetId[];
  /** Minutes before the window to wake and plan (null = no pre-window wake), and minutes after it to wake and react. */
  pre: number | null;
  post: number | null;
  /** Minutes after the window the markets stay active (regime.ts); at least `post` + 15 (regime.ts). The active period starts `pre` minutes before it. */
  active?: number;
}

/** The session windows, in one place. Times are local to their exchange, so the UTC moment follows daylight saving by itself. */
export const SESSIONS: SessionWindow[] = [
  { id: "tokyo-open", name: "Tokyo open", tz: "Asia/Tokyo", time: "09:00", markets: ["xyz:SP500", "xyz:XYZ100"], pre: 90, post: 10, active: 60 },
  { id: "london-open", name: "London open", tz: "Europe/London", time: "08:00", pre: 90, post: 10, active: 90 },
  { id: "us-open", name: "US cash open", tz: "America/New_York", time: "09:30", pre: 90, post: 10, active: 390 },
  { id: "nymex-settle", name: "NYMEX crude settlement", tz: "America/New_York", time: "14:30", markets: ["xyz:CL", "xyz:BRENTOIL"], pre: 90, post: 10, active: 15 },
  { id: "us-moc", name: "US MOC imbalance window", tz: "America/New_York", time: "15:50", pre: 20, post: null },
  { id: "us-close", name: "US cash close", tz: "America/New_York", time: "16:00", pre: 90, post: 10 },
];

/** How far `tz` is ahead of UTC at the instant `t`, in ms (from the wall clock Intl reports there). */
function offsetAt(t: number, tz: Tz): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(t)).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - Math.floor(t / 1000) * 1000;
}

/** The UTC instant of a local wall-clock time on a local calendar date (two passes, so a day with a clock change still lands right). */
export function zonedToUtc(y: number, m: number, d: number, hh: number, mm: number, tz: Tz): number {
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  const first = wall - offsetAt(wall, tz);
  return wall - offsetAt(first, tz);
}

export interface Occurrence { window: SessionWindow; t: number; key: string }

/** Every occurrence of every window whose local date is within a day of `now`'s UTC date (weekdays only). Sorted by time. */
export function occurrences(now: number, windows: SessionWindow[] = SESSIONS, spanDays = 3): Occurrence[] {
  const out: Occurrence[] = [];
  const base = Math.floor(now / DAY) * DAY;
  for (let i = -1; i < spanDays; i++) {
    const day = new Date(base + i * DAY);
    const y = day.getUTCFullYear(), m = day.getUTCMonth() + 1, d = day.getUTCDate();
    const dow = day.getUTCDay(); // the calendar date's weekday, the same in every time zone
    if (dow === 0 || dow === 6) continue;
    for (const w of windows) {
      const [hh, mm] = w.time.split(":").map(Number);
      const t = zonedToUtc(y, m, d, hh!, mm!, w.tz);
      out.push({ window: w, t, key: `${w.id}|${t}` });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

const marketsOf = (w: SessionWindow) => (w.markets ? w.markets.map((m) => ASSETS[m].label).join(", ") : "all markets");
export const iso = (t: number) => new Date(t).toISOString().slice(0, 16) + "Z";

export interface DueSession { key: string; reason: string }

/** Windows whose pre (T-pre) or post (T+post) moment has come and has not fired yet; a post wake is only valid for an hour after the window. Pure: the caller records `key`s. */
export function dueSessions(now: number, fired: ReadonlySet<string>, windows: SessionWindow[] = SESSIONS): DueSession[] {
  const out: DueSession[] = [];
  for (const o of occurrences(now, windows)) {
    const { window: w, t } = o;
    if (w.pre !== null && now >= t - w.pre * MIN && now < t && !fired.has(`${o.key}|pre`)) out.push({ key: `${o.key}|pre`, reason: `session T-${w.pre}: ${w.name} (${marketsOf(w)}) at ${iso(t)}` });
    if (w.post !== null && now >= t + w.post * MIN && now < t + 60 * MIN && !fired.has(`${o.key}|post`)) out.push({ key: `${o.key}|post`, reason: `session T+${w.post}: ${w.name} (${marketsOf(w)}) was due ${iso(t)}` });
  }
  return out;
}

/** The next `n` windows from `now`, for display. */
export function nextSessions(now: number, n = 4, windows: SessionWindow[] = SESSIONS): { at: string; name: string; markets: string }[] {
  return occurrences(now, windows, 4).filter((o) => o.t > now).slice(0, n).map((o) => ({ at: iso(o.t), name: o.window.name, markets: marketsOf(o.window) }));
}
