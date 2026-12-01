import { ASSET_IDS, labelOf } from "../../backend/src/assets.js";
import type { DeskClient, State } from "../../client/src/index.js";

export type Mids = Record<string, number>;
/** Open quantity per "asset side" key, e.g. "xyz:SP500 short" -> "66.435". */
export type Positions = Record<string, string>;
export interface Snap { at: number; mids: Mids; positions: Positions }
export interface Level { asset: string; px: number }
export interface WakeCfg { movePct: number; nearPct: number; minGapSec: number; tickSec: number }

const MOVERS = ASSET_IDS;
const short = labelOf;
const pct = (a: number, b: number) => ((a - b) / b) * 100;

/** Pure: why should we run a tick now? null = keep sleeping. `levels` are working-order prices / triggers. */
export function wakeReason(cfg: WakeCfg, last: Snap, cur: Snap, levels: Level[]): string | null {
  const mins = Math.round((cur.at - last.at) / 60_000);
  if (cur.at - last.at < cfg.minGapSec * 1000) return null;
  for (const k of new Set([...Object.keys(last.positions), ...Object.keys(cur.positions)])) {
    const was = last.positions[k], now = cur.positions[k];
    if (was !== now) return `position ${!was ? "opened" : !now ? "closed" : "changed"}: ${k} ${was ?? "-"} -> ${now ?? "-"}`;
  }
  for (const a of MOVERS) {
    const [from, to] = [last.mids[a], cur.mids[a]];
    if (!from || !to) continue;
    const m = pct(to, from);
    if (Math.abs(m) >= cfg.movePct) return `${short(a)} ${m > 0 ? "+" : ""}${m.toFixed(2)}% in ${mins}m`;
  }
  for (const { asset, px } of levels) {
    const [from, to] = [last.mids[asset], cur.mids[asset]];
    if (!to) continue;
    // Only on entering the zone: price already hovering there at the last tick must not re-wake every min gap.
    if (Math.abs(pct(to, px)) <= cfg.nearPct && !(from && Math.abs(pct(from, px)) <= cfg.nearPct)) return `${short(asset)} ${to} within ${cfg.nearPct}% of order level ${px}`;
  }
  return cur.at - last.at >= cfg.tickSec * 1000 ? "scheduled" : null;
}

export async function fetchMids(): Promise<Mids> {
  const res = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "allMids", dex: "xyz" }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid allMids ${res.status}`);
  return Object.fromEntries(Object.entries((await res.json()) as Record<string, string>).map(([k, v]) => [k, Number(v)]));
}

/** Positions and working-order levels from the desk state (the only non-free call, so callers throttle it). */
export async function fetchDesk(desk: DeskClient): Promise<{ positions: Positions; levels: Level[]; full: State["positions"] }> {
  const s = await desk.state();
  return {
    positions: Object.fromEntries(s.positions.map((p) => [`${p.asset} ${p.positionSide}`, p.quantity])),
    full: s.positions,
    levels: s.orders.flatMap((o) => [o.price, o.triggerPrice].filter(Boolean).map((px) => ({ asset: o.asset, px: Number(px) }))),
  };
}
