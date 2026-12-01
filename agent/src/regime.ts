import { ASSET_IDS, ASSETS, type AssetId } from "../../backend/src/assets.js";
import { eventMatches, PRE_MIN, type EventRec } from "./events.js";
import { occurrences, SESSIONS, type SessionWindow } from "./sessions.js";

const MIN = 60_000;
export const EVENT_ACTIVE_AFTER_MIN = 60;
/** The T+post react wake must run in the active regime: every window stays active at least this long after its post wake. */
export const REACT_MARGIN_MIN = 15;
export type Regime = "active" | "quiet";

/**
 * Activity regime per asset: "active" from `pre` minutes before a session window that moves it until `active` minutes after it, at least `post` + 15 so the react wake is still inside (see SESSIONS: the US cash day is
 * 08:00-16:00 NY including the pre-open plan wake, London 06:30-09:30, ...), or from T-90m to T+60m of a scheduled event about its group; otherwise "quiet".
 * Computed from the same table that schedules the session wakes, so the plan wake at T-pre is already inside the active period.
 */
export function regimes(now: number, events: EventRec[], windows: SessionWindow[] = SESSIONS): Record<AssetId, Regime> {
  const occ = occurrences(now, windows);
  return Object.fromEntries(ASSET_IDS.map((a) => {
    const session = occ.some(({ window: w, t }) => (!w.markets || w.markets.includes(a)) && now >= t - (w.pre ?? 0) * MIN && now < t + Math.max(w.active ?? 0, (w.post ?? 0) + REACT_MARGIN_MIN) * MIN);
    const event = events.some((e) => eventMatches(e, a) && now >= e.t - PRE_MIN * MIN && now < e.t + EVENT_ACTIVE_AFTER_MIN * MIN);
    return [a, session || event ? "active" : "quiet"];
  })) as Record<AssetId, Regime>;
}

/** One line for the heartbeat: "indices active, gold quiet, oil quiet" (a group is active when any of its markets is). */
export function regimeLine(r: Record<AssetId, Regime>): string {
  const groups = new Map<string, Regime>();
  for (const a of ASSET_IDS) groups.set(ASSETS[a].group, r[a] === "active" || groups.get(ASSETS[a].group) === "active" ? "active" : "quiet");
  return [...groups].map(([g, v]) => `${g} ${v}`).join(", ");
}
export const anyActive = (r: Record<AssetId, Regime>) => ASSET_IDS.some((a) => r[a] === "active");

/** The assets whose soft triggers are not escalated: quiet and with no position or working order (anything held gets full attention). */
export const quietAssets = (r: Record<AssetId, Regime>, held: { asset: string }[]): Set<string> => new Set(ASSET_IDS.filter((a) => r[a] === "quiet" && !held.some((h) => h.asset === a)));

/** The assets within 30 minutes after a session window's T+0 or a scheduled event's time: a move then is the open playing out. */
export function justOpened(now: number, events: EventRec[], windows: SessionWindow[] = SESSIONS): Set<string> {
  const occ = occurrences(now, windows);
  return new Set(ASSET_IDS.filter((a) => occ.some(({ window: w, t }) => (!w.markets || w.markets.includes(a)) && now >= t && now < t + 30 * MIN) || events.some((e) => eventMatches(e, a) && now >= e.t && now < e.t + 30 * MIN)));
}

/** The session window (or event) an asset is in right now, as one key; "off" outside every one. A thesis level wakes once per such window. */
export function sessionKey(now: number, asset: string, events: EventRec[], windows: SessionWindow[] = SESSIONS): string {
  for (const { window: w, t } of occurrences(now, windows)) {
    if ((!w.markets || w.markets.includes(asset as AssetId)) && now >= t - (w.pre ?? 0) * MIN && now < t + Math.max(w.active ?? 0, (w.post ?? 0) + REACT_MARGIN_MIN) * MIN) return `${w.id}|${t}`;
  }
  const e = events.find((x) => eventMatches(x, asset as AssetId) && now >= x.t - PRE_MIN * MIN && now < x.t + EVENT_ACTIVE_AFTER_MIN * MIN);
  return e ? `event|${e.t}|${e.name}` : "off";
}
