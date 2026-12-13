import { expect, test } from "bun:test";
import type { State } from "../../client/src/index";
import { summarizeAsset, summarizeCandles, type Candle } from "./context";
import { ASSET_IDS } from "../../backend/src/assets";
import { decide } from "./decide";
import { createSoftGate } from "./soft";
import { buildSnapshot, estTokens, parseScreen, stopsNear, triggers } from "./screen";

const NOW = Date.UTC(2026, 11, 2, 12);
const H = 3_600_000;
const state = (over: Partial<State> = {}): State => ({
  account: { balance: "50000", totalUnrealizedPnl: "0", availableBalance: "40000", totalInitialMargin: "10000" },
  positions: [], orders: [], mids: { "xyz:SP500": 7000, "xyz:XYZ100": 27000 }, ...over,
});
const pos = { positionId: "p1", asset: "xyz:SP500", positionSide: "long" as const, quantity: "1", entryPrice: "6990", unrealizedPnl: "10", liquidationPrice: "6800" };
const stop = (trig: string) => ({ orderId: "urn:prp-order:s1", type: "stop_market", side: "sell", positionSide: "long", status: "open", asset: "xyz:SP500", quantity: "1", triggerPrice: trig, reduceOnly: true });
const base = { wake: "scheduled", mode: "ok" as const, state: state(), stale: [] as { orderId: string; text: string }[], lastEscalationAt: NOW - H, now: NOW, maxQuietHours: 6, nearPct: 0.15 };
const tiers = (i: Parameters<typeof triggers>[0]) => triggers(i).map((t) => `${t.tier}:${t.key.split(":")[0]}`);
const near = state({ positions: [pos], orders: [stop("6985")] }); // stop 0.21% from price

test("a quiet scheduled wake has no trigger", () => {
  expect(triggers(base)).toEqual([]);
});

test("HARD: position opened / changed / closed, manual tick, narrative flip, a move of 0.8% or more, the first run", () => {
  expect(tiers({ ...base, wake: "position opened: xyz:SP500 long - -> 1" })).toEqual(["hard:fill"]);
  expect(tiers({ ...base, wake: "position closed: xyz:SP500 long 1 -> -" })).toEqual(["hard:fill"]);
  expect(tiers({ ...base, wake: "position changed: xyz:SP500 long 1 -> 2" })).toEqual(["hard:fill"]);
  expect(triggers({ ...base, wake: "manual" })[0]).toMatchObject({ tier: "hard", reason: "manual tick" });
  expect(triggers({ ...base, flip: "narrative flip: gold" })[0]).toMatchObject({ tier: "hard", reason: "narrative flip: gold" });
  expect(tiers({ ...base, wake: "SP500 +0.8% in 7m" })).toEqual(["hard:bigmove"]);
  expect(tiers({ ...base, wake: "GOLD -1.5% in 12m" })).toEqual(["hard:bigmove"]);
  expect(triggers({ ...base, lastEscalationAt: null })[0]).toMatchObject({ tier: "hard", reason: "no escalation yet" });
});

test("SOFT: a stop near price, an order level touched, a stale entry, a smaller move, the quiet backstop", () => {
  const s = triggers({ ...base, state: near });
  expect(s).toEqual([{ tier: "soft", kind: "stop", key: "stop:urn:prp-order:s1:6985", asset: "xyz:SP500", reason: expect.stringContaining("SP500 stop 6985") }]);
  const entry = { ...stop("7005"), orderId: "e1", type: "limit", side: "buy", reduceOnly: false, price: "7005", triggerPrice: undefined }; // 0.07% away
  expect(triggers({ ...base, state: state({ orders: [entry] }) })[0]).toMatchObject({ tier: "soft", key: "level:xyz:SP500:7005" });
  expect(triggers({ ...base, stale: [{ orderId: "e9", text: "STALE" }] })[0]).toMatchObject({ tier: "soft", key: "stale:e9" });
  expect(triggers({ ...base, wake: "SP500 +0.5% in 7m" })[0]).toMatchObject({ tier: "soft", key: "move:SP500" });
  expect(triggers({ ...base, lastEscalationAt: NOW - 6 * H })[0]).toMatchObject({ tier: "soft", key: "quiet" });
  expect(triggers({ ...base, lastEscalationAt: NOW - 5.9 * H })).toEqual([]);
});

test("a stop near price is soft, not hard; one without a position, or farther than 0.3%, is nothing", () => {
  expect(tiers({ ...base, state: near })).toEqual(["soft:stop"]);
  expect(stopsNear(near)).toHaveLength(1);
  expect(triggers({ ...base, state: state({ positions: [pos], orders: [stop("6900")] }) })).toEqual([]);
  expect(triggers({ ...base, state: state({ orders: [stop("6985")] }) })).toEqual([]);
});

test("a moved stop is a new key", () => {
  const key = (trig: string) => triggers({ ...base, state: state({ positions: [pos], orders: [stop(trig)] }) })[0]!.key;
  expect(key("6985")).not.toBe(key("6990"));
});

test("at 80% of the budget only a fill triggers; soft triggers, manual, flips and moves do not", () => {
  const r = { ...base, mode: "restricted" as const };
  expect(tiers({ ...r, wake: "position changed: xyz:SP500 long 1 -> 2" })).toEqual(["hard:fill"]);
  expect(triggers({ ...r, state: near })).toEqual([]);
  for (const wake of ["manual", "SP500 +1.2% in 7m"]) expect(triggers({ ...r, wake })).toEqual([]);
  expect(triggers({ ...r, flip: "narrative flip: gold", stale: [{ orderId: "e", text: "x" }], lastEscalationAt: null })).toEqual([]);
});

test("an exhausted budget triggers nothing, whatever happens", () => {
  const x = { ...base, mode: "exhausted" as const };
  for (const wake of ["manual", "position opened: x", "scheduled", "SP500 +2% in 5m"]) expect(triggers({ ...x, wake, lastEscalationAt: null, state: near, flip: "narrative flip: oil" })).toEqual([]);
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
  for (const part of ["POS SP500 long 1 @6990", "stop 6950", "SP500 1h: last 7000.0", "Bias long above 6950", "BIAS long 60%", "14:00 Fed speaker", "last escalation 95m ago", "aggressiveness high"]) expect(s).toContain(part);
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

test("watch and breakeven facts reach the snapshot", () => {
  const s = buildSnapshot({
    now: NOW, wake: "scheduled", state: state(), candles: [], stale: [], thesis: "t", lastDecision: "d", news: null, sinceEscalationMin: 5, aggressiveness: "high",
    watch: ["SP500 stop 6985 is 0.21% from price (1/3 wakes)"], breakevens: ["breakeven armed: xyz:SP500 long at 7050 (stop to entry when crossed)"],
  });
  expect(s).toContain("watching: SP500 stop 6985 is 0.21% from price (1/3 wakes)");
  expect(s).toContain("breakeven armed: xyz:SP500 long at 7050");
});

test("approach wakes: every level (thesis, order, stop) starts with the manager, a quiet market only reaches the screener, another hard trigger still takes the senior", () => {
  const go = (wake: string, quiet?: Set<string>) => {
    const t = triggers({ ...base, wake, quiet });
    return { t, d: decide({ triggers: t, mode: "ok", escalationTimes: [], now: NOW, maxPerHour: 4, gate: createSoftGate().evaluate([], NOW, { softPersist: 3, softCooldownMin: 120 }) }) };
  };
  expect(go("SP500 7421 approaching thesis level 7425 (0.4 ATR)").d).toMatchObject({ tier: "manager" });
  expect(go("SP500 7421 approaching order level 7425 (0.4 ATR)").d).toMatchObject({ tier: "manager" });
  expect(go("SP500 7421 approaching stop level 7425 (0.4 ATR)").d).toMatchObject({ tier: "manager" });
  expect(go("manual | SP500 7421 approaching order level 7425 (0.4 ATR)").d).toMatchObject({ tier: "senior" }); // a manual tick in the same wake wants the senior
  const q = go("SP500 7421 approaching order level 7425 (0.4 ATR)", new Set(["xyz:SP500"]));
  expect(q.t).toEqual([]);
  expect(q.d).toMatchObject({ tier: null, needsScreen: true });
});

test("a quiet market drops its soft triggers (move, stop, level, stale) but not a fill or a big move", () => {
  const quiet = new Set(["xyz:SP500"]);
  expect(triggers({ ...base, wake: "SP500 +0.5% in 7m", quiet })).toEqual([]);
  expect(triggers({ ...base, state: near, quiet })).toEqual([]);
  expect(triggers({ ...base, stale: [{ orderId: "e9", asset: "xyz:SP500", text: "STALE" }], quiet })).toEqual([]);
  expect(triggers({ ...base, wake: "NASDAQ +0.5% in 7m", quiet })).toHaveLength(1); // another market, not quiet
  expect(tiers({ ...base, wake: "SP500 +0.9% in 7m", quiet })).toEqual(["hard:bigmove"]);
  expect(tiers({ ...base, wake: "position opened: xyz:SP500 long - -> 1", quiet })).toEqual(["hard:fill"]);
});

test("plan wakes carry the levels-in-reach line", () => {
  expect(buildSnapshot({ now: NOW, wake: "session T-90: US", state: state(), candles: [], stale: [], thesis: "t", lastDecision: "", news: null, sinceEscalationMin: 5, aggressiveness: "high", reach: "levels in reach this session: SP500 7025 thesis 0.4ATR above" })).toContain("levels in reach this session: SP500 7025");
});

import { exemptFromCap } from "./soft";
test("an approach to a level with an order or stop is exempt from the hourly cap; a thesis level (manager) is not", () => {
  const t = (w: string) => triggers({ ...base, wake: w });
  expect(exemptFromCap(t("SP500 7421 approaching order level 7425 (0.4 ATR)"))).toBe(true);
  expect(exemptFromCap(t("SP500 7421 approaching stop level 7425 (0.4 ATR)"))).toBe(true);
  expect(exemptFromCap(t("SP500 7421 approaching thesis level 7425 (0.4 ATR)"))).toBe(false);
});

test("an upkeep wake is a hard trigger, exempt from the hourly cap, and survives a restricted budget", () => {
  const w = "upkeep: SP500 short stop 7506.5 outside the liq buffer at 40x, price 7510 is past the furthest allowed stop 7499.14: cannot tighten past price";
  expect(triggers({ ...base, wake: w })[0]).toMatchObject({ tier: "hard", kind: "upkeep" });
  expect(triggers({ ...base, wake: w, mode: "restricted" })[0]).toMatchObject({ tier: "hard", kind: "upkeep" });
  expect(exemptFromCap(triggers({ ...base, wake: w }))).toBe(true);
});

test("a missed-fill wake is a hard trigger, exempt from the hourly cap", () => {
  const w = "missed fill: SP500 short limit 7424.9 now 2.3 ATR away, thesis moving without us";
  expect(triggers({ ...base, wake: w })[0]).toMatchObject({ tier: "hard", kind: "missed" });
  expect(exemptFromCap(triggers({ ...base, wake: w }))).toBe(true);
});

test("a chase-ended wake is a hard trigger, exempt from the hourly cap", () => {
  const w = "chase ended (rejected 3 times in a row, last error: bad tick): SP500 short, thesis entry unfilled";
  expect(triggers({ ...base, wake: w })[0]).toMatchObject({ tier: "hard", kind: "chase" });
  expect(exemptFromCap(triggers({ ...base, wake: w }))).toBe(true);
});

test("a move on an asset with a resting entry goes to the screener (no soft trigger); a big move and other assets still escalate", () => {
  const resting = new Set(["xyz:SP500"]);
  expect(triggers({ ...base, wake: "SP500 +0.5% (1.2 ATR) in 7m", restingEntry: resting })).toEqual([]);
  expect(triggers({ ...base, wake: "NASDAQ +0.5% (1.2 ATR) in 7m", restingEntry: resting })[0]).toMatchObject({ tier: "soft", kind: "move" });
  expect(tiers({ ...base, wake: "SP500 +0.9% in 7m", restingEntry: resting })).toEqual(["hard:bigmove"]);
  expect(triggers({ ...base, wake: "missed fill: SP500 short limit 7424.9 now 2.3 ATR away, thesis moving without us", restingEntry: resting })[0]).toMatchObject({ tier: "hard", kind: "missed" });
  const d = decide({ triggers: triggers({ ...base, wake: "SP500 +0.5% (1.2 ATR) in 7m", restingEntry: resting }), mode: "ok", escalationTimes: [], now: NOW, maxPerHour: 4, gate: createSoftGate().evaluate([], NOW, { softPersist: 3, softCooldownMin: 120 }) });
  expect(d).toMatchObject({ tier: null, needsScreen: true });
});

import { LIVE } from "../../backend/test/account.test";
import { marginQty } from "./confidence";
test("the snapshot labels the account: equity is the size, the wallet balance is flagged as after isolated margin", () => {
  const text = buildSnapshot({ now: NOW, wake: "scheduled", state: state({ account: LIVE }), candles: [], stale: [], thesis: "t", lastDecision: "", news: null, sinceEscalationMin: 5, aggressiveness: "high" });
  expect(text).toContain("equity (marginBalance) 48785.05");
  expect(text).toContain("free margin (availableBalance) 27871.25");
  expect(text).toContain("realized balance 49091.20");
  expect(text).toContain("wallet 31833.76 (after isolated margin: NOT the account size)");
  expect(text).not.toMatch(/\bbal 31833/);
});

test("marginQty sizes against equity, with no double subtraction of the margin already in use", () => {
  const equity = 48785.05, used = Number(LIVE.totalInitialMargin);
  const right = marginQty(equity, used, 0.8, 40, 7000, 3); // (0.8 x 48785.05 - 21219.94) x 40 / 7000
  expect(right).toBeCloseTo(((0.8 * equity - used) * 40) / 7000, 2);
  const wallet = marginQty(Number(LIVE.balance), used, 0.8, 40, 7000, 3); // the old input: the wallet already lost the position margin that `used` counts again
  expect(wallet).toBeLessThan(right / 3);
});

// a three-rung short ladder 7005 / 7030 / 7060 on SP500 (mid 7000), one stop 7100 and take profit 6800, as Propr lists it
const rungs = () => [1, 2, 3].flatMap((i) => {
  const g = `g${i}`, legOf = (id: string, type: string, trig: string) => ({ orderId: `${id}${i}`, type, side: "buy", positionSide: "long", status: "open", asset: "xyz:SP500", quantity: String(i), triggerPrice: trig, reduceOnly: true, orderGroupId: g });
  return [{ orderId: `urn:prp-order:e${i}`, type: "limit", side: "sell", positionSide: "short", status: "open", asset: "xyz:SP500", quantity: String(i), price: String([7005, 7030, 7060][i - 1]), reduceOnly: false, orderGroupId: g }, legOf("s", "stop_market", "7100"), legOf("t", "take_profit_market", "6800")];
});

test("a ladder is one LADDER line in the snapshot, the lone orders keep theirs, and it never crowds them out of the 12 listed", () => {
  const lone = { ...stop("6950"), orderId: "urn:prp-order:lone" };
  const s = buildSnapshot({ now: NOW, wake: "scheduled", state: state({ orders: [...rungs(), lone] }), candles: [], stale: [], thesis: "t", lastDecision: "d", news: null, sinceEscalationMin: 5, aggressiveness: "high" });
  expect(s).toContain("LADDER SP500 short zone 7005-7060: 3 rungs resting [7005 x1 id=urn:prp-order:e1, 7030 x2 id=urn:prp-order:e2, 7060 x3 id=urn:prp-order:e3] avg 7040.8333 SL 7100 TP 6800; nothing filled yet"); // full ids: cancel_order needs one
  expect(s.split("\n").filter((l) => l.startsWith("ORD"))).toHaveLength(1);
});

test("soft triggers: a ladder is one level and one stop, not one per rung", () => {
  const mid3 = (px: number) => state({ mids: { "xyz:SP500": px, "xyz:XYZ100": 27000 }, orders: rungs() });
  const t = triggers({ ...base, state: mid3(7006) }).filter((x) => x.kind === "level");
  expect(t.map((x) => x.key)).toEqual(["level:xyz:SP500:7005"]); // not the deeper rungs' 7030 / 7060, nor three copies of the take profit
  const held = state({ mids: { "xyz:SP500": 7098, "xyz:XYZ100": 27000 }, positions: [{ ...pos, positionSide: "short" as const }], orders: rungs() });
  expect(stopsNear(held)).toHaveLength(1);
});

test("the snapshot's POS stop is the position's own: a waiting ladder rung's stop leg is not shown as its stop", () => {
  const short = { ...pos, positionSide: "short" as const };
  const s = buildSnapshot({ now: NOW, wake: "scheduled", state: state({ positions: [short], orders: rungs() }), candles: [], stale: [], thesis: "t", lastDecision: "d", news: null, sinceEscalationMin: 5, aggressiveness: "high" });
  expect(s).toContain("stop NONE");
  const own = { ...stop("7110"), side: "buy", positionSide: "short" };
  expect(buildSnapshot({ now: NOW, wake: "scheduled", state: state({ positions: [short], orders: [...rungs(), own] }), candles: [], stale: [], thesis: "t", lastDecision: "d", news: null, sinceEscalationMin: 5, aggressiveness: "high" })).toContain("stop 7110");
});
