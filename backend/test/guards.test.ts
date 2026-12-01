import { expect, test } from "bun:test";
import { closedOnly, type Candle } from "../src/candles";
import { atr, atrStopError, entryGuardError, extremeError, levelError, limitEntryError, rrError, swingLevels, thesisPrices } from "../src/guards";

const H4 = 14_400_000;
const NOW = Date.UTC(2026, 11, 3, 12);
const bar = (i: number, h: number, l: number, c = (h + l) / 2): Candle => ({ t: NOW - (40 - i) * H4, o: c, h, l, c });

test("limit-only: a long rests below the mid, a short above it, at least the offset; no price = market = refused", () => {
  expect(limitEntryError("long", 6993, 7000, 0.1)).toBeNull();
  expect(limitEntryError("short", 7007, 7000, 0.1)).toBeNull();
  expect(limitEntryError("long", 7000, 7000, 0.1)).toContain("marketable");
  expect(limitEntryError("long", 7001, 7000, 0.1)).toContain("marketable");
  expect(limitEntryError("short", 6999, 7000, 0.1)).toContain("marketable");
  expect(limitEntryError("long", 6996, 7000, 0.1)).toContain("only 0.057% from the mid");
  expect(limitEntryError("long", undefined, 7000, 0.1)).toContain("must be limit orders");
  expect(limitEntryError("short", undefined, 7000, 0.1)).toContain("must be limit orders");
});

test("ATR is the mean true range of the last 14 closed candles; too few is null", () => {
  const rows = Array.from({ length: 20 }, (_, i) => bar(i, 7035, 6965, 7000)); // range 70, no gaps
  expect(atr(rows)).toBe(70);
  expect(atr(rows.slice(0, 14))).toBeNull();
  const gap = [...rows.slice(0, 14), { ...bar(14, 7135, 7065, 7100) }]; // the last bar gaps 100 up from the previous close: TR = max(70, 135, 65)
  expect(atr(gap)).toBeCloseTo((13 * 70 + 135) / 14);
});

test("the stop floor is minStopAtr x the 4h ATR, both directions of travel", () => {
  expect(atrStopError(7000, 6965, 70, 0.5)).toBeNull();
  expect(atrStopError(7000, 7035, 70, 0.5)).toBeNull();
  expect(atrStopError(7000, 6966, 70, 0.5)).toContain("below 0.5 x the 4h ATR14 70.00 = 35.00");
  expect(atrStopError(7000, 6900, null, 0.5)).toContain("not enough 4h candles");
});

test("reward:risk is at least minRR, either side", () => {
  expect(rrError(7000, 6950, 7100, 2)).toBeNull();
  expect(rrError(7000, 6950, 7099, 2)).toContain("1.98");
  expect(rrError(7000, 7050, 6900, 2)).toBeNull();
  expect(rrError(7000, 7050, 6950, 2)).toContain("reward:risk is 1.00");
});

test("anti-chase against the last hour's extreme", () => {
  const hour = (h: number, l: number) => [bar(0, h, l)];
  expect(extremeError("long", 6990, hour(7010, 6980))).toBeNull();
  expect(extremeError("long", 7003, hour(7010, 6980))).toContain("within 0.1% of the last hour's high 7010");
  expect(extremeError("short", 6985, hour(7010, 6980))).toContain("within 0.1% of the last hour's low 6980");
  expect(extremeError("short", 7005, hour(7010, 6980))).toBeNull();
  expect(extremeError("long", 7000, [])).toContain("no candles");
});

test("swing levels: pivots among the last N closed candles, plus the window's high and low", () => {
  const rows = [bar(0, 10, 5), bar(1, 12, 6), bar(2, 11, 4), bar(3, 13, 7), bar(4, 12, 6)];
  expect(swingLevels(rows, 20).sort((x, y) => x - y)).toEqual([4, 4, 12, 13, 13]); // window high 13 and low 4, pivots 12 (high), 4 (low), 13 (high)
  expect(swingLevels(rows, 3).sort((x, y) => x - y)).toEqual([4, 13, 13]); // only the last three bars count
});

test("the forming candle is not closed; closedOnly drops it", () => {
  const rows = [bar(38, 1, 1), bar(39, 1, 1), { t: NOW - 3_600_000, o: 1, h: 1, l: 1, c: 1 }];
  expect(closedOnly(rows, "4h", NOW)).toHaveLength(2);
});

test("THESIS prices come from the Levels table and section only", () => {
  const thesis = "## Thesis\nSP500 7650->6888 selloff, 40x\n\n## Levels\n| | SP500 | XYZ100 |\n|-|-|-|\n| 78.6% | 7,487 | 27803 |\n| Shelf | 7398-7437 | 27350-27530 |\nplain line under levels 6888\n\n## Live setups\n- SP500 short 7424.9";
  expect(thesisPrices(thesis).sort((a, b) => a - b)).toEqual([6888, 7398, 7437, 7487, 27350, 27530, 27803]) // names (SP500) and percentages (78.6%) are not prices;
  expect(thesisPrices("no table here 7000")).toEqual([]);
});

const lv = { tolerancePct: 0.15, thesis: [7487, 7398], swings4h: [6900, 7120], swings1d: [6800] };
test("level anchoring: the limit sits at the level, and the level is real for its source", () => {
  expect(levelError({ ...lv, entry: 7487, level: 7487, source: "thesis" })).toBeNull();
  expect(levelError({ ...lv, entry: 7480, level: 7487, source: "thesis" })).toBeNull(); // 0.09%
  expect(levelError({ ...lv, entry: 7470, level: 7487, source: "thesis" })).toContain("not within 0.15% of the level");
  expect(levelError({ ...lv, entry: 7300, level: 7300, source: "thesis" })).toContain("THESIS Levels table");
  expect(levelError({ ...lv, entry: 6900, level: 6900, source: "4h" })).toBeNull();
  expect(levelError({ ...lv, entry: 7120, level: 7120, source: "4h" })).toBeNull();
  expect(levelError({ ...lv, entry: 7000, level: 7000, source: "4h" })).toContain("last 20 closed 4h");
  expect(levelError({ ...lv, entry: 6800, level: 6800, source: "1d" })).toBeNull();
  expect(levelError({ ...lv, entry: 6900, level: 6900, source: "1d" })).toContain("last 10 closed 1d");
  expect(levelError({ ...lv, entry: 7000, level: 7000, source: "event" })).toBeNull(); // an event level needs only the anchor
});

test("entryGuardError combines them in order: limit, reward:risk, stop floor, extreme", () => {
  const closed = Array.from({ length: 40 }, (_, i) => bar(i, 7035, 6965, 7000));
  const c5 = [{ t: NOW - 600_000, o: 7000, h: 7003, l: 6997, c: 7000 }];
  const cfg = { minEntryOffsetPct: 0.1, minStopAtr: 0.5, minRR: 2 };
  const ok = { side: "long" as const, entry: 6990, mid: 7000, stop: 6930, tp: 7130, cfg, now: NOW, candles5m: c5, candles4h: closed };
  expect(entryGuardError(ok)).toBeNull();
  expect(entryGuardError({ ...ok, entry: undefined })).toContain("limit orders");
  expect(entryGuardError({ ...ok, tp: 7040 })).toContain("reward:risk");
  expect(entryGuardError({ ...ok, stop: 6970, tp: 7050 })).toContain("4h ATR14");
  expect(entryGuardError({ ...ok, candles5m: [{ ...c5[0]!, h: 6992 }] })).toContain("last hour's high");
  expect(entryGuardError({ ...ok, side: "short", entry: 7010, stop: 7070, tp: 6870 })).toBeNull();
});
