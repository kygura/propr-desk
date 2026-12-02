import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { labelOf } from "../../backend/src/assets";
const MIDS = { "xyz:SP500": 7400, "xyz:XYZ100": 27000, "xyz:GOLD": 4000 };
import { levelsInReach, reachAtr, thesisLevels, thesisZones } from "./levels";

test("the PLAYBOOK Levels table maps its columns to assets, ranges give both edges", () => {
  const lv = thesisLevels(readFileSync(new URL("../../PLAYBOOK.md", import.meta.url), "utf8"), MIDS);
  const sp = lv.filter((l) => l.asset === "xyz:SP500").map((l) => l.px), nq = lv.filter((l) => l.asset === "xyz:XYZ100").map((l) => l.px);
  expect(sp).toEqual(expect.arrayContaining([7650, 7487, 7398, 7437, 7359, 7269, 6888]));
  expect(nq).toEqual(expect.arrayContaining([28586, 27350, 27530, 24926]));
  expect(lv.every((l) => l.kind === "thesis")).toBe(true);
  expect(lv.some((l) => l.px === 61.8 || l.px === 78.6 || l.px === 50)).toBe(false); // row labels are not levels
});

test("thousands commas, other header names, and unparseable cells are handled", () => {
  const t = "## Levels\n| | NASDAQ | GOLD | Notes |\n|-|-|-|-|\n| shelf | 27,350-27,530 | tbd | 9999 |\n| x | n/a | ~4,010 (approx) | |\n\n| 1 | 2 |\n";
  expect(thesisLevels(t, MIDS).map((l) => `${labelOf(l.asset)} ${l.px}`)).toEqual(["NASDAQ 27350", "NASDAQ 27530", "GOLD 4010"]);
  expect(thesisLevels("no table here", MIDS)).toEqual([]);
  // only numbers within 25% of the asset's mid, and none without a mid; comma-separated lists split
  const far = "| | SP500 |\n|-|-|\n| a | 7,398, 7437 |\n| b | 120 |\n| c | 2000 |\n";
  expect(thesisLevels(far, MIDS).map((l) => l.px)).toEqual([7398, 7437]);
  expect(thesisLevels(far, {})).toEqual([]);
});

test("levels in reach: within 2 x sqrt(2h) ATRs, nearest first, with the order flag", () => {
  const lv = [{ asset: "xyz:SP500", px: 7030, kind: "thesis" as const }, { asset: "xyz:SP500", px: 7028, kind: "order" as const }, { asset: "xyz:SP500", px: 7100, kind: "thesis" as const }, { asset: "xyz:SP500", px: 6990, kind: "thesis" as const }];
  const line = levelsInReach(lv, { "xyz:SP500": 7000 }, { "xyz:SP500": 10 }, labelOf)!;
  expect(reachAtr()).toBeCloseTo(2.83, 2);
  expect(line).toContain("SP500 6990 thesis 1.0ATR below; SP500 7028 order 2.8ATR above");
  expect(line).not.toContain("7100"); // 10 ATR away
  expect(line).not.toContain("7030"); // 3.0 ATR is beyond the reach of 2.83
  expect(levelsInReach(lv, { "xyz:SP500": 7000 }, {}, labelOf)).toBeNull(); // no ATR: nothing computed
});

test("thesisZones: only a cell with a range of two distinct prices under the market's column is a zone", () => {
  const t = "## Levels\n| Level | SP500 | NASDAQ |\n|-|-|-|\n| Breakdown shelf | 7398-7437 | 27,350 - 27,530 |\n| Fib | 7269 | 27000 to 27100 |\n| Same | 7300-7300 | 61.8% |\n";
  expect(thesisZones(t, "xyz:SP500")).toEqual([{ asset: "xyz:SP500", lo: 7398, hi: 7437, label: "Breakdown shelf" }]);
  expect(thesisZones(t, "xyz:XYZ100").map((z) => [z.lo, z.hi, z.label])).toEqual([[27350, 27530, "Breakdown shelf"], [27000, 27100, "Fib"]]);
  expect(thesisZones(t, "xyz:GOLD")).toEqual([]); // no column for it
  expect(thesisZones("no table at all 7398-7437", "xyz:SP500")).toEqual([]);
  expect(thesisLevels(t, MIDS).filter((l) => l.asset === "xyz:SP500").map((l) => l.px)).toEqual(expect.arrayContaining([7398, 7437, 7269])); // the flattened levels are as before
});
