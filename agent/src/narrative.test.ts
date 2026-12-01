import { expect, test } from "bun:test";
import { assembleDigest, DIGEST_MAX_CHARS, narrativeFlips, parseNarratives } from "./narrative";

const prev = [
  "09:00 FOMC minutes - hawkish tilt - indices down, gold down",
  "NARRATIVE: indices - rate-cut hopes - steady",
  "NARRATIVE: gold - safe-haven bid - strengthening",
  "NARRATIVE: oil - OPEC+ supply cut - fading",
].join("\n");

test("NARRATIVE lines are parsed per group, case and spacing tolerant, first one per group wins", () => {
  expect(parseNarratives(prev)).toEqual([
    { group: "indices", theme: "rate-cut hopes", status: "steady" },
    { group: "gold", theme: "safe-haven bid", status: "strengthening" },
    { group: "oil", theme: "OPEC+ supply cut", status: "fading" },
  ]);
  expect(parseNarratives("narrative:  Gold -  real yields up  - Flipped vs previous")).toEqual([{ group: "gold", theme: "real yields up", status: "flipped vs previous" }]);
  expect(parseNarratives("NARRATIVE: gold - a - steady\nNARRATIVE: gold - b - fading")).toHaveLength(1);
  for (const bad of ["NARRATIVE: crypto - x - steady", "NARRATIVE: gold - only two parts", "gold - x - steady", "no narrative here", ""]) expect(parseNarratives(bad)).toEqual([]);
});

test("a flipped status, or a changed theme versus the previous digest, is a flip", () => {
  const flipped = prev.replace("safe-haven bid - strengthening", "real yields up - flipped vs previous");
  expect(narrativeFlips(prev, flipped)).toEqual(["gold"]);
  const reworded = prev.replace("OPEC+ supply cut - fading", "demand worries - steady");
  expect(narrativeFlips(prev, reworded)).toEqual(["oil"]);
  expect(narrativeFlips(prev, prev.replace("rate-cut hopes - steady", "Rate-cut  hopes - strengthening"))).toEqual([]); // same theme, case and spacing aside
  expect(narrativeFlips(prev, prev)).toEqual([]);
});

test("no flip without something to compare, and a new group is not a flip", () => {
  expect(narrativeFlips(null, prev)).toEqual([]);
  expect(narrativeFlips("No market-moving news.", prev)).toEqual([]);
  expect(narrativeFlips("NARRATIVE: gold - safe-haven bid - steady", prev)).toEqual([]);
  expect(narrativeFlips(prev, "No market-moving news.")).toEqual([]);
});

test("the stored digest keeps narrative lines first, at most 8 headlines and 3 narrative lines, within the cap", () => {
  const heads = Array.from({ length: 12 }, (_, i) => `1${i}:00 headline ${i} - something - indices`);
  const out = assembleDigest([...heads, ...prev.split("\n"), "NARRATIVE: gold - dup - steady"].join("\n"));
  const lines = out.split("\n");
  expect(lines.slice(0, 3).every((l) => l.startsWith("NARRATIVE:"))).toBe(true);
  expect(lines).toHaveLength(3 + 8);
  expect(lines.at(-1)).toContain("headline 7");
  expect(out).not.toContain("dup");
  const huge = assembleDigest(Array.from({ length: 12 }, () => "x".repeat(400)).join("\n") + "\n" + prev);
  expect(huge.length).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
  expect(huge.startsWith("NARRATIVE:")).toBe(true);
  expect(DIGEST_MAX_CHARS).toBeLessThanOrEqual(1800);
});

test("a normal digest fits the cap without losing a line", () => {
  const heads = Array.from({ length: 8 }, (_, i) => `1${i}:00 Reuters - Fed speaker ${i} says policy is restrictive and data dependent - indices and gold lower, oil flat`);
  const out = assembleDigest([...heads, ...prev.split("\n").filter((l) => l.startsWith("NARRATIVE"))].join("\n"));
  expect(out.split("\n")).toHaveLength(11);
  expect(out.length).toBeLessThan(DIGEST_MAX_CHARS);
});
