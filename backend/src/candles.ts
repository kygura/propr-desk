// Hyperliquid candles, shared by the agent and the server-side order guards. Plain fetch, no state.

export interface Candle { t: number; o: number; h: number; l: number; c: number }
export const INTERVAL_MS: Record<string, number> = { "5m": 300_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };

export interface FetchOpts {
  /** Give up after this long (default 20s; the server uses less, a Vercel function has a limit). */
  timeoutMs?: number;
  /** Reuse the same request for this long (default: no cache). */
  cacheMs?: number;
}
const cache = new Map<string, { at: number; rows: Promise<Candle[]> }>();
export const clearCandleCache = () => cache.clear();

/** Hyperliquid candles, oldest first (at most the last 300). Throws when the API is down. */
export function fetchCandles(asset: string, interval: string, hours: number, opts: FetchOpts = {}): Promise<Candle[]> {
  const key = `${asset}|${interval}|${hours}`, now = Date.now();
  const hit = cache.get(key);
  if (opts.cacheMs && hit && now - hit.at < opts.cacheMs) return hit.rows;
  const rows = (async () => {
    const res = await fetch("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "candleSnapshot", req: { coin: asset, interval, startTime: now - Math.min(hours, 2160) * 3_600_000, endTime: now } }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    });
    if (!res.ok) throw new Error(`Hyperliquid candles ${res.status}`);
    const raw = (await res.json()) as { t: number; o: string; h: string; l: string; c: string }[];
    return raw.slice(-300).map((k) => ({ t: k.t, o: Number(k.o), h: Number(k.h), l: Number(k.l), c: Number(k.c) }));
  })();
  if (opts.cacheMs) {
    cache.set(key, { at: now, rows });
    rows.catch(() => cache.delete(key)); // a failure is not cached
  }
  return rows;
}

/** Candles that have finished: the one still forming is dropped. */
export const closedOnly = (rows: Candle[], interval: string, now: number): Candle[] => rows.filter((r) => r.t + INTERVAL_MS[interval]! <= now);
