// Hyperliquid candles, shared by the agent and the server-side order guards. Plain fetch, no state.

export interface Candle { t: number; o: number; h: number; l: number; c: number }
export const INTERVAL_MS: Record<string, number> = { "5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };

/** Hyperliquid candles, oldest first (at most the last 300). Throws when the API is down. */
export async function fetchCandles(asset: string, interval: string, hours: number): Promise<Candle[]> {
  const now = Date.now();
  const res = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin: asset, interval, startTime: now - Math.min(hours, 2160) * 3_600_000, endTime: now } }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid candles ${res.status}`);
  const rows = (await res.json()) as { t: number; o: string; h: string; l: string; c: string }[];
  return rows.slice(-300).map((k) => ({ t: k.t, o: Number(k.o), h: Number(k.h), l: Number(k.l), c: Number(k.c) }));
}

/** Candles that have finished: the one still forming is dropped. */
export const closedOnly = (rows: Candle[], interval: string, now: number): Candle[] => rows.filter((r) => r.t + INTERVAL_MS[interval]! <= now);
