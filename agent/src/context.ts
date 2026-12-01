import { labelOf } from "../../backend/src/assets.js";
import type { Order, Position } from "../../client/src/index.js";

export interface Candle { t: number; o: number; h: number; l: number; c: number }
export const INTERVALS = ["15m", "1h", "4h"] as const;
const HOUR = 3_600_000;

/** Hyperliquid candles, oldest first (at most the last 300). */
export async function fetchCandles(asset: string, interval: string, hours: number): Promise<Candle[]> {
  const now = Date.now();
  const res = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin: asset, interval, startTime: now - Math.min(hours, 2160) * HOUR, endTime: now } }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid candles ${res.status}`);
  const rows = (await res.json()) as { t: number; o: string; h: string; l: string; c: string }[];
  return rows.slice(-300).map((k) => ({ t: k.t, o: Number(k.o), h: Number(k.h), l: Number(k.l), c: Number(k.c) }));
}

/** The get_candles tool's 'MM-DD HH:MM o h l c' lines. */
export const candleLines = (rows: Candle[]) =>
  rows.map((k) => `${new Date(k.t).toISOString().slice(5, 16).replace("T", " ")} ${k.o} ${k.h} ${k.l} ${k.c}`).join("\n");

const px = (n: number) => (Math.abs(n) >= 1000 ? n.toFixed(1) : n.toFixed(2));

/** Last close, UTC-day and 24h ranges, trend vs the 20-bar mean, 14-bar ATR. Null without candles. */
function stats(rows: Candle[]) {
  const last = rows.at(-1);
  if (!last) return null;
  const range = (from: number) => {
    const r = rows.filter((k) => k.t >= from);
    return `${px(Math.min(...r.map((k) => k.l)))}-${px(Math.max(...r.map((k) => k.h)))}`;
  };
  const d = new Date(last.t);
  const win = rows.slice(-20);
  const mean = win.reduce((s, k) => s + k.c, 0) / win.length;
  const dev = ((last.c - mean) / mean) * 100;
  const tr = rows.slice(-14).map((k, i, a) => {
    const prev = i ? a[i - 1]!.c : rows[rows.length - a.length - 1]?.c ?? k.o;
    return Math.max(k.h - k.l, Math.abs(k.h - prev), Math.abs(k.l - prev));
  });
  const atr = tr.reduce((s, x) => s + x, 0) / tr.length;
  return {
    last: last.c, day: range(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())), h24: range(last.t - 24 * HOUR),
    trend: dev > 0.1 ? "up" : dev < -0.1 ? "down" : "flat", dev, bars: win.length, atr, atrPct: (atr / last.c) * 100,
  };
}
const signedPct = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;

/** One compact line: last close, UTC-session and 24h high/low, trend vs the 20-bar mean, 14-bar ATR. */
export function summarizeCandles(asset: string, interval: string, rows: Candle[]): string {
  const name = `${labelOf(asset)} ${interval}`;
  const t = stats(rows);
  if (!t) return `${name}: no candles`;
  return `${name}: last ${px(t.last)} | UTC day ${t.day} | 24h ${t.h24} | trend ${t.trend} (${signedPct(t.dev)} vs ${t.bars}-bar mean) | ATR14 ${px(t.atr)} (${t.atrPct.toFixed(2)}%)`;
}

/** One line per asset for every timeframe together (the screener's budget does not grow with the number of markets). `byInterval` is keyed by interval. */
export function summarizeAsset(asset: string, byInterval: Record<string, Candle[]>): string {
  const ivs = Object.entries(byInterval).flatMap(([iv, rows]) => { const t = stats(rows); return t ? [[iv, t] as const] : []; });
  if (!ivs.length) return `${labelOf(asset)}: no candles`;
  const [, main] = ivs.find(([iv]) => iv === "1h") ?? ivs[0]!;
  return `${labelOf(asset)} ${px(main.last)} | day ${main.day} | 24h ${main.h24} | ${ivs.map(([iv, t]) => `${iv} ${t.trend} ${signedPct(t.dev)} atr ${t.atrPct.toFixed(2)}%`).join(" | ")}`;
}

export const BIG_MOVE_PCT = 0.8;
/** A wake reason that is a big price move: "SP500 +0.92% in 7m" with at least BIG_MOVE_PCT. */
export const isBigMove = (wake: string) => {
  const m = wake.match(/([+-]?\d+(?:\.\d+)?)% in \d+m/);
  return !!m && !wake.includes("within") && Math.abs(Number(m[1])) >= BIG_MOVE_PCT;
};

export const BIG_MOVE_GAP_MIN = 15; // a big move forces a news check at most this often

/** Why the news search is required this tick (null = not due): never searched, the interval passed, or a big move woke us (at most one forced check per BIG_MOVE_GAP_MIN). */
export function newsDue(lastSearchAt: number | null, now: number, everyMinutes: number, wake: string): string | null {
  if (lastSearchAt === null) return isBigMove(wake) ? `big move (${wake})` : "no search since the agent started";
  const mins = Math.floor((now - lastSearchAt) / 60_000);
  if (isBigMove(wake) && mins >= BIG_MOVE_GAP_MIN) return `big move (${wake})`;
  return mins >= everyMinutes ? `last search ${mins}m ago (every ${everyMinutes}m)` : null;
}

export interface StaleSetup { orderId: string; asset: string; side: string; price: number; ageHours: number | null; distancePct: number; reasons: string[] }

const noAgeLogged = new Set<string>();

/**
 * Unfilled entries (resting non-reduce-only limits) older than `staleSetupHours` or farther than `maxEntryDistancePct` from the mid.
 * Skipped: partially filled entries, entries whose asset + side already has an open position, the distance rule while the order is
 * younger than 2 ticks, and (with `flagged`, orderId -> when it was last flagged) an order flagged less than staleSetupHours/2 ago.
 * `flagged` is updated here, and forgets orders that are gone.
 */
export function staleSetups(
  orders: Pick<Order, "orderId" | "asset" | "type" | "side" | "status" | "price" | "reduceOnly" | "createdAt">[],
  mids: Record<string, number>,
  positions: Pick<Position, "asset" | "positionSide">[],
  now: number,
  cfg: { staleSetupHours: number; maxEntryDistancePct: number; tickSeconds: number },
  flagged: Map<string, number> = new Map(),
): StaleSetup[] {
  for (const id of flagged.keys()) if (!orders.some((o) => o.orderId === id)) flagged.delete(id);
  return orders.flatMap((o) => {
    const price = Number(o.price), mid = mids[o.asset];
    if (o.type !== "limit" || o.reduceOnly === true || !(price > 0) || !mid || o.status === "partially_filled") return [];
    if (positions.some((p) => p.asset === o.asset && p.positionSide === (o.side === "buy" ? "long" : "short"))) return [];
    const born = Date.parse(o.createdAt ?? "");
    const ageHours = Number.isFinite(born) ? (now - born) / HOUR : null;
    if (ageHours === null && !noAgeLogged.has(o.orderId)) {
      noAgeLogged.add(o.orderId);
      console.warn(`order ${o.orderId} has no createdAt: the stale-age rule is skipped for it`);
    }
    const distancePct = (Math.abs(price - mid) / mid) * 100;
    const young = ageHours !== null && ageHours * 3600 < 2 * cfg.tickSeconds;
    const reasons = [
      ...(ageHours !== null && ageHours >= cfg.staleSetupHours ? [`older than ${cfg.staleSetupHours}h`] : []),
      ...(distancePct > cfg.maxEntryDistancePct && !young ? [`farther than ${cfg.maxEntryDistancePct}% from the mid`] : []),
    ];
    if (!reasons.length) return [];
    const was = flagged.get(o.orderId);
    if (was !== undefined && now - was < (cfg.staleSetupHours / 2) * HOUR) return [];
    flagged.set(o.orderId, now);
    return [{ orderId: o.orderId, asset: o.asset, side: o.side, price, ageHours, distancePct, reasons }];
  });
}

export const staleLine = (s: StaleSetup) =>
  `STALE ENTRY ${labelOf(s.asset)} ${s.side} limit ${s.price} id=${s.orderId} (${s.ageHours === null ? "age unknown" : `${s.ageHours.toFixed(1)}h old`}, ${s.distancePct.toFixed(2)}% from mid): ${s.reasons.join(", ")}`;
