import { expect, test } from "bun:test";
import { isBigMove, newsDue, staleLine, staleSetups, summarizeCandles, type Candle } from "./context";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 2, 12, 0);
// Hourly candles ending at NOW - 1h: closes 100..123 rising, range 2 per bar.
const rising = (n = 24): Candle[] => Array.from({ length: n }, (_, i) => ({ t: NOW - (n - i) * H, o: 100 + i, h: 101 + i, l: 99 + i, c: 100 + i + 0.5 }));

test("candle summary: last close, UTC-day and 24h ranges, trend, ATR", () => {
  const line = summarizeCandles("xyz:SP500", "1h", rising());
  expect(line).toStartWith("SP500 1h: last 123.50 |");
  expect(line).toContain("UTC day 111.00-124.00"); // candles since 00:00 of the last candle's day (11:00 on)
  expect(line).toContain("24h 99.00-124.00");
  expect(line).toContain("trend up");
  expect(line).toContain("ATR14 2.00"); // every bar: high-low 2 beats the 1.5 gap to the previous close
});

test("candle summary: falling and flat trends, empty input", () => {
  const down = rising().map((k, i) => ({ ...k, o: 200 - i, h: 201 - i, l: 199 - i, c: 200 - i }));
  expect(summarizeCandles("xyz:XYZ100", "4h", down)).toContain("trend down");
  const flat = rising().map((k) => ({ ...k, o: 100, h: 101, l: 99, c: 100 }));
  expect(summarizeCandles("xyz:XYZ100", "15m", flat)).toContain("trend flat");
  expect(summarizeCandles("xyz:SP500", "1h", [])).toBe("SP500 1h: no candles");
});

test("news is due when never searched, when the interval passed, or on a big move", () => {
  expect(newsDue(null, NOW, 60, "scheduled")).toContain("no search");
  expect(newsDue(NOW - 59 * 60_000, NOW, 60, "scheduled")).toBeNull();
  expect(newsDue(NOW - 60 * 60_000, NOW, 60, "manual")).toContain("every 60m");
  expect(newsDue(NOW - 5 * 60_000, NOW, 60, "SP500 +0.52% in 7m")).toContain("big move");
  expect(newsDue(NOW - 5 * 60_000, NOW, 60, "NASDAQ -1.1% in 12m")).toContain("big move");
});

test("only price moves count as a big move", () => {
  expect(isBigMove("SP500 +0.52% in 7m")).toBe(true);
  for (const w of ["scheduled", "manual", "startup", "SP500 7000 within 0.15% of order level 7010", "position opened: xyz:SP500 long 0 -> 1"]) expect(isBigMove(w)).toBe(false);
});

const entry = (o: object) => ({ orderId: "o1", asset: "xyz:SP500", type: "limit", side: "buy", price: "6990", reduceOnly: false, createdAt: new Date(NOW - 2 * H).toISOString(), ...o });
const cfg = { staleSetupHours: 12, maxEntryDistancePct: 0.6 };
const mids = { "xyz:SP500": 7000 };

test("stale entries: fresh and near is fine; old, or far, or both is flagged with the reasons", () => {
  expect(staleSetups([entry({})], mids, NOW, cfg)).toEqual([]);
  const old = staleSetups([entry({ createdAt: new Date(NOW - 12 * H).toISOString() })], mids, NOW, cfg);
  expect(old).toHaveLength(1);
  expect(old[0]!.reasons).toEqual(["older than 12h"]);
  const far = staleSetups([entry({ price: "6900" })], mids, NOW, cfg); // 1.43% away
  expect(far[0]!.reasons).toEqual(["farther than 0.6% from the mid"]);
  const both = staleSetups([entry({ price: "7100", createdAt: new Date(NOW - 30 * H).toISOString() })], mids, NOW, cfg);
  expect(both[0]!.reasons).toHaveLength(2);
  expect(staleLine(both[0]!)).toContain("30.0h old");
});

test("stale detection leaves protective legs, unknown ages and mids alone", () => {
  const legs = [entry({ type: "stop_market", price: undefined, reduceOnly: true, createdAt: new Date(NOW - 99 * H).toISOString() }), entry({ type: "limit", reduceOnly: true, price: "6000" })];
  expect(staleSetups(legs, mids, NOW, cfg)).toEqual([]);
  expect(staleSetups([entry({ price: "6990", createdAt: undefined })], mids, NOW, cfg)).toEqual([]); // near, age unknown: not stale
  expect(staleSetups([entry({ createdAt: undefined, price: "6900" })], mids, NOW, cfg)[0]!.ageHours).toBeNull();
  expect(staleSetups([entry({})], {}, NOW, cfg)).toEqual([]); // no mid: cannot judge
});
