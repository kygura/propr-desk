import type { Order } from "../../client/src/index.js";

export interface Candle { t: number; o: number; h: number; l: number; c: number }
export const INTERVALS = ["15m", "1h", "4h"] as const;
const HOUR = 3_600_000;
const label = (asset: string) => asset.split(":")[1] ?? asset;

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

/** One compact line: last close, UTC-session and 24h high/low, trend vs the 20-bar mean, 14-bar ATR. */
export function summarizeCandles(asset: string, interval: string, rows: Candle[]): string {
  const name = `${label(asset)} ${interval}`;
  const last = rows.at(-1);
  if (!last) return `${name}: no candles`;
  const range = (from: number) => {
    const r = rows.filter((k) => k.t >= from);
    return `${px(Math.min(...r.map((k) => k.l)))}-${px(Math.max(...r.map((k) => k.h)))}`;
  };
  const dayStart = Date.UTC(new Date(last.t).getUTCFullYear(), new Date(last.t).getUTCMonth(), new Date(last.t).getUTCDate());
  const win = rows.slice(-20);
  const mean = win.reduce((s, k) => s + k.c, 0) / win.length;
  const dev = ((last.c - mean) / mean) * 100;
  const trend = dev > 0.1 ? "up" : dev < -0.1 ? "down" : "flat";
  const tr = rows.slice(-14).map((k, i, a) => {
    const prev = i ? a[i - 1]!.c : rows[rows.length - a.length - 1]?.c ?? k.o;
    return Math.max(k.h - k.l, Math.abs(k.h - prev), Math.abs(k.l - prev));
  });
  const atr = tr.reduce((s, x) => s + x, 0) / tr.length;
  return `${name}: last ${px(last.c)} | UTC day ${range(dayStart)} | 24h ${range(last.t - 24 * HOUR)} | trend ${trend} (${dev >= 0 ? "+" : ""}${dev.toFixed(2)}% vs ${win.length}-bar mean) | ATR14 ${px(atr)} (${((atr / last.c) * 100).toFixed(2)}%)`;
}

/** A wake reason that is a big price move ("SP500 +0.52% in 7m"). */
export const isBigMove = (wake: string) => /[+-]?\d+(\.\d+)?% in \d+m/.test(wake) && !wake.includes("within");

/** Why the news search is required this tick (null = not due): never searched, the interval passed, or a big move woke us. */
export function newsDue(lastSearchAt: number | null, now: number, everyMinutes: number, wake: string): string | null {
  if (isBigMove(wake)) return `big move (${wake})`;
  if (lastSearchAt === null) return "no search since the agent started";
  const mins = Math.floor((now - lastSearchAt) / 60_000);
  return mins >= everyMinutes ? `last search ${mins}m ago (every ${everyMinutes}m)` : null;
}

export interface StaleSetup { orderId: string; asset: string; side: string; price: number; ageHours: number | null; distancePct: number; reasons: string[] }

/** Unfilled entries (resting non-reduce-only limits) that are older than `staleSetupHours` or farther than `maxEntryDistancePct` from the mid. */
export function staleSetups(orders: Pick<Order, "orderId" | "asset" | "type" | "side" | "price" | "reduceOnly" | "createdAt">[], mids: Record<string, number>, now: number, cfg: { staleSetupHours: number; maxEntryDistancePct: number }): StaleSetup[] {
  return orders.flatMap((o) => {
    const price = Number(o.price), mid = mids[o.asset];
    if (o.type !== "limit" || o.reduceOnly === true || !(price > 0) || !mid) return [];
    const born = Date.parse(o.createdAt ?? "");
    const ageHours = Number.isFinite(born) ? (now - born) / HOUR : null;
    const distancePct = (Math.abs(price - mid) / mid) * 100;
    const reasons = [
      ...(ageHours !== null && ageHours >= cfg.staleSetupHours ? [`older than ${cfg.staleSetupHours}h`] : []),
      ...(distancePct > cfg.maxEntryDistancePct ? [`farther than ${cfg.maxEntryDistancePct}% from the mid`] : []),
    ];
    return reasons.length ? [{ orderId: o.orderId, asset: o.asset, side: o.side, price, ageHours, distancePct, reasons }] : [];
  });
}

export const staleLine = (s: StaleSetup) =>
  `STALE ENTRY ${label(s.asset)} ${s.side} limit ${s.price} id=${s.orderId} (${s.ageHours === null ? "age unknown" : `${s.ageHours.toFixed(1)}h old`}, ${s.distancePct.toFixed(2)}% from mid): ${s.reasons.join(", ")}`;
