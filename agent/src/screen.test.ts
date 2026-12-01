import { expect, test } from "bun:test";
import type { State } from "../../client/src/index";
import { summarizeAsset, summarizeCandles, type Candle } from "./context";
import { ASSET_IDS } from "../../backend/src/assets";
import { buildSnapshot, estTokens, forcedEscalation, parseScreen, stopNear } from "./screen";

const NOW = Date.UTC(2026, 11, 2, 12);
const H = 3_600_000;
const state = (over: Partial<State> = {}): State => ({
  account: { balance: "50000", totalUnrealizedPnl: "0", availableBalance: "40000", totalInitialMargin: "10000" },
  positions: [], orders: [], mids: { "xyz:SP500": 7000, "xyz:XYZ100": 27000 }, ...over,
});
const pos = { positionId: "p1", asset: "xyz:SP500", positionSide: "long" as const, quantity: "1", entryPrice: "6990", unrealizedPnl: "10", liquidationPrice: "6800" };
const stop = (trig: string) => ({ orderId: "urn:prp-order:s1", type: "stop_market", side: "sell", positionSide: "long", status: "open", asset: "xyz:SP500", quantity: "1", triggerPrice: trig, reduceOnly: true });
const base = { wake: "scheduled", mode: "ok" as const, state: state(), staleCount: 0, lastEscalationAt: NOW - H, now: NOW, maxQuietHours: 6 };

test("a quiet scheduled tick is left to the screener", () => {
  expect(forcedEscalation(base)).toBeNull();
});

test("forced: position opened / changed / closed, manual tick, stale entries, first run, and the quiet-hours backstop", () => {
  expect(forcedEscalation({ ...base, wake: "position opened: xyz:SP500 long - -> 1" })).toContain("position opened");
  expect(forcedEscalation({ ...base, wake: "position closed: xyz:SP500 long 1 -> -" })).toContain("position closed");
  expect(forcedEscalation({ ...base, wake: "manual" })).toBe("manual tick");
  expect(forcedEscalation({ ...base, staleCount: 2 })).toBe("2 stale entries");
  expect(forcedEscalation({ ...base, lastEscalationAt: null })).toBe("no escalation yet");
  expect(forcedEscalation({ ...base, lastEscalationAt: NOW - 6 * H })).toContain("quiet for 6h");
  expect(forcedEscalation({ ...base, lastEscalationAt: NOW - 5.9 * H })).toBeNull();
});

test("forced: a stop within 0.3% of price, only with an open position", () => {
  const near = state({ positions: [pos], orders: [stop("6985")] }); // 0.21%
  expect(stopNear(near)).toContain("SP500 stop 6985");
  expect(forcedEscalation({ ...base, state: near })).toContain("stop 6985");
  expect(forcedEscalation({ ...base, state: state({ positions: [pos], orders: [stop("6900")] }) })).toBeNull(); // 1.4% away
  expect(forcedEscalation({ ...base, state: state({ orders: [stop("6985")] }) })).toBeNull(); // no position
});

test("at 80% of the budget only fills and stop proximity escalate", () => {
  const r = { ...base, mode: "restricted" as const };
  expect(forcedEscalation({ ...r, wake: "position changed: xyz:SP500 long 1 -> 2" })).toContain("position changed");
  expect(forcedEscalation({ ...r, state: state({ positions: [pos], orders: [stop("6985")] }) })).toContain("stop");
  expect(forcedEscalation({ ...r, wake: "manual" })).toBeNull();
  expect(forcedEscalation({ ...r, staleCount: 3 })).toBeNull();
  expect(forcedEscalation({ ...r, lastEscalationAt: null })).toBeNull();
  expect(forcedEscalation({ ...r, lastEscalationAt: NOW - 30 * H })).toBeNull();
});

test("an exhausted budget escalates nothing, whatever happens", () => {
  const x = { ...base, mode: "exhausted" as const };
  for (const wake of ["manual", "position opened: x", "scheduled"]) expect(forcedEscalation({ ...x, wake, staleCount: 5, lastEscalationAt: null })).toBeNull();
  expect(forcedEscalation({ ...x, state: state({ positions: [pos], orders: [stop("6999")] }) })).toBeNull();
});

test("the snapshot stays under 2k tokens even when every section is at its limit", () => {
  const long = (n: number) => "x".repeat(n);
  const big = state({
    positions: Array.from({ length: 6 }, (_, i) => ({ ...pos, positionId: `p${i}`, asset: ASSET_IDS[i % 5]! })),
    orders: Array.from({ length: 20 }, (_, i) => ({ ...stop("6985"), orderId: `urn:prp-order:${long(30)}${i}`, asset: ASSET_IDS[i % 5]! })),
  });
  const s = buildSnapshot({
    now: NOW, wake: long(500), state: big, candles: Array.from({ length: 6 }, () => long(400)), stale: Array.from({ length: 6 }, () => long(400)),
    thesis: long(20_000), lastDecision: long(5_000), news: long(5_000), sinceEscalationMin: 12, aggressiveness: "high",
  });
  expect(estTokens(s)).toBeLessThan(2000);
});

test("a typical snapshot has the pieces the screener needs", () => {
  const s = buildSnapshot({
    now: NOW, wake: "scheduled", state: state({ positions: [pos], orders: [stop("6950")] }), candles: ["SP500 1h: last 7000.0 | trend up"], stale: [],
    thesis: "## Thesis\nBias long above 6950", lastDecision: "BIAS long 60% inval 6950", news: "14:00 Fed speaker", sinceEscalationMin: 95, aggressiveness: "high",
  });
  for (const part of ["POS SP500 long 1 @6990", "stop 6950", "SP500 1h: last 7000.0", "Bias long above 6950", "BIAS long 60%", "14:00 Fed speaker", "last escalation 95m ago", "mode high"]) expect(s).toContain(part);
  expect(estTokens(s)).toBeLessThan(600);
});

test("the screener verdict is read from JSON, tolerant of text around it, and unreadable output is null", () => {
  expect(parseScreen('{"escalate": true, "reason": "price at 7000"}')).toEqual({ escalate: true, reason: "price at 7000" });
  expect(parseScreen('Sure:\n```json\n{"escalate": false}\n```')).toEqual({ escalate: false, reason: "" });
  for (const bad of ["", "escalate", '{"escalate": "yes"}', "{not json}"]) expect(parseScreen(bad)).toBeNull();
});

const bars = (n: number, base: number): Candle[] => Array.from({ length: n }, (_, i) => ({ t: Date.UTC(2026, 11, 2, 12) - (n - i) * 900_000, o: base + i, h: base + i + 2, l: base + i - 2, c: base + i + 1 }));
const byIv = (base: number) => ({ "15m": bars(192, base), "1h": bars(96, base), "4h": bars(84, base) });

test("five markets cost the screener no more tokens than two did: one candle line per market", () => {
  const before = ["xyz:SP500", "xyz:XYZ100"].flatMap((a) => Object.entries(byIv(7000)).map(([iv, rows]) => summarizeCandles(a, iv, rows)));
  const after = ASSET_IDS.map((a) => summarizeAsset(a, byIv(7000)));
  expect(after).toHaveLength(5);
  expect(estTokens(after.join("\n"))).toBeLessThan(estTokens(before.join("\n")));
  for (const l of after) { expect(l).toContain("15m"); expect(l).toContain("4h"); }
  expect(after[2]).toStartWith("GOLD ");
});

test("a typical five-market snapshot is well under 2k tokens, and shows every market", () => {
  const s = buildSnapshot({
    now: NOW, wake: "scheduled",
    state: state({ mids: { "xyz:SP500": 7000, "xyz:XYZ100": 27000, "xyz:GOLD": 4000, "xyz:CL": 60, "xyz:BRENTOIL": 64 }, positions: [pos], orders: [stop("6950")] }),
    candles: ASSET_IDS.map((a) => summarizeAsset(a, byIv(7000))), stale: [], thesis: "Bias long above 6950", lastDecision: "BIAS long 60%",
    news: "14:00 Fed speaker\n15:30 EIA inventories", sinceEscalationMin: 95, aggressiveness: "high",
  });
  for (const m of ["SP500", "NASDAQ", "GOLD", "WTI", "BRENT"]) expect(s).toContain(m);
  expect(estTokens(s)).toBeLessThan(1200);
});

test("a narrative flip escalates once without the screener, but never past the budget stops", () => {
  const flip = "narrative flip: gold";
  expect(forcedEscalation({ ...base, flip })).toBe(flip);
  expect(forcedEscalation({ ...base, flip: null })).toBeNull();
  expect(forcedEscalation({ ...base, mode: "restricted", flip })).toBeNull(); // only fills and stops from 80%
  expect(forcedEscalation({ ...base, mode: "exhausted", flip })).toBeNull(); // nothing at 100%
  expect(forcedEscalation({ ...base, wake: "position opened: x", flip })).toContain("position opened"); // a fill outranks it
});
