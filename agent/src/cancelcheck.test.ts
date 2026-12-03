import { describe, expect, test } from "bun:test";
import { cancelGrounds, parseVerdict, reviewInput, verifyGrounds, type CancelCtx, type CancelGrounds } from "./cancelcheck";

const long = { asset: "xyz:SP500", side: "long" as const, price: 6990, rung: 2 as number | null };
const short = { ...long, side: "short" as const, price: 7010 };
const ctx = (o: Partial<CancelCtx> = {}): CancelCtx => ({ order: long, mid: 7000, maxEntryDistancePct: 0.1, digest: null, thesis: "", ...o });
const v = (g: CancelGrounds, o?: Partial<CancelCtx>) => verifyGrounds(g, ctx(o));

describe("the schema", () => {
  test("accepts each kind and refuses an unknown kind, a bad rung or a long text", () => {
    for (const g of [{ kind: "invalidation_hit", level: 6950 }, { kind: "stale_distance" }, { kind: "higher_rung_setup", asset: "xyz:CL", rung: 3 }, { kind: "narrative_flip", quote: "x" }, { kind: "other", text: "x" }]) expect(cancelGrounds.safeParse(g).success).toBe(true);
    expect(cancelGrounds.safeParse({ kind: "cleanup" }).success).toBe(false);
    expect(cancelGrounds.safeParse({ kind: "higher_rung_setup", asset: "xyz:CL", rung: 6 }).success).toBe(false);
    expect(cancelGrounds.safeParse({ kind: "higher_rung_setup", asset: "xyz:CL", rung: 2.5 }).success).toBe(false);
    expect(cancelGrounds.safeParse({ kind: "narrative_flip", quote: "x".repeat(201) }).success).toBe(false);
    expect(cancelGrounds.safeParse({ kind: "other", text: "x".repeat(301) }).success).toBe(false);
  });
});

describe("invalidation_hit", () => {
  test("a long is invalidated when the mid is below the level, a short when it is above", () => {
    expect(v({ kind: "invalidation_hit", level: 7100 }, { thesis: "| Level | 7100 |" }).verified).toBe(true); // mid 7000 < 7100
    expect(v({ kind: "invalidation_hit", level: 6900 }, { thesis: "| Level | 6900 |" }).verified).toBe(false); // mid 7000 is not below 6900
    expect(v({ kind: "invalidation_hit", level: 6900 }, { order: short, thesis: "| Level | 6900 |" }).verified).toBe(true); // mid 7000 > 6900
    expect(v({ kind: "invalidation_hit", level: 7100 }, { order: short, thesis: "| Level | 7100 |" }).verified).toBe(false);
  });
  test("the level must be in the thesis (within 0.1%) or beyond the order's own price on the losing side", () => {
    expect(v({ kind: "invalidation_hit", level: 7100 }).verified).toBe(false); // crossed, but neither in the thesis nor beyond the order
    expect(v({ kind: "invalidation_hit", level: 7100 }, { thesis: "Levels 7,100.0 and 7250" }).verified).toBe(true);
    expect(v({ kind: "invalidation_hit", level: 7100 }, { thesis: "shelf 7105-7140" }).verified).toBe(true); // 7105 is within 0.1% of 7100
    expect(v({ kind: "invalidation_hit", level: 7100 }, { thesis: "shelf 7120-7140" }).verified).toBe(false);
    expect(v({ kind: "invalidation_hit", level: 7100 }, { order: { ...long, price: 7200 } }).verified).toBe(true); // 7100 is under the long's own price 7200, and the mid is below it
    expect(v({ kind: "invalidation_hit", level: 6900 }, { order: { ...short, price: 6800 } }).verified).toBe(true); // 6900 is over the short's own price 6800, and the mid is above it
  });
  test("no live mid is unverified, and the detail says what was compared", () => {
    const r = v({ kind: "invalidation_hit", level: 7100 }, { mid: undefined, thesis: "7100" });
    expect(r.verified).toBe(false);
    expect(r.detail).toContain("no live mid");
    expect(v({ kind: "invalidation_hit", level: 7100 }, { thesis: "7100" }).detail).toContain("mid 7000 is below the level 7100");
  });
});

describe("stale_distance", () => {
  test("verified only when the order is farther from the mid than the setting", () => {
    expect(v({ kind: "stale_distance" }).verified).toBe(true); // 10 / 7000 = 0.143% > 0.1%
    expect(v({ kind: "stale_distance" }, { maxEntryDistancePct: 0.2 }).verified).toBe(false);
    expect(v({ kind: "stale_distance" }, { order: short }).verified).toBe(true);
    expect(v({ kind: "stale_distance" }, { mid: undefined }).verified).toBe(false);
    expect(v({ kind: "stale_distance" }, { maxEntryDistancePct: undefined }).verified).toBe(false);
    expect(v({ kind: "stale_distance" }).detail).toContain("0.143%");
  });
});

describe("higher_rung_setup", () => {
  test("never verified by code: the claimed rung goes to the reviewer", () => {
    expect(v({ kind: "higher_rung_setup", asset: "xyz:SP500", rung: 3 }).verified).toBe(false);
    expect(v({ kind: "higher_rung_setup", asset: "xyz:SP500", rung: 3 }).detail).toContain("not computed by code");
    expect(v({ kind: "higher_rung_setup", asset: "xyz:SP500", rung: 2 }).verified).toBe(false);
    expect(v({ kind: "higher_rung_setup", asset: "xyz:SP500", rung: 1 }).verified).toBe(false);
    expect(v({ kind: "higher_rung_setup", asset: "xyz:SP500", rung: 5 }, { order: { ...long, rung: null } }).verified).toBe(false);
  });
  test("a resting index order is not given up for a non-index setup on the rung alone", () => {
    expect(v({ kind: "higher_rung_setup", asset: "xyz:CL", rung: 5 }).verified).toBe(false);
    expect(v({ kind: "higher_rung_setup", asset: "xyz:GOLD", rung: 5 }).verified).toBe(false);
    expect(v({ kind: "higher_rung_setup", asset: "xyz:CL", rung: 5 }).detail).toContain("index order");
  });
});

describe("narrative_flip", () => {
  const digest = "INDICES | 09:00 - CPI hot - bearish\nNARRATIVE: indices - rate-cut hopes - flipped vs previous\nNARRATIVE: gold - safe haven bid - steady\nEVENT: 2026-12-05T13:30Z - NFP - indices";
  test("verified only when the quoted line is the order's group and says flipped", () => {
    expect(v({ kind: "narrative_flip", quote: "rate-cut hopes - flipped vs previous" }, { digest }).verified).toBe(true);
    expect(v({ kind: "narrative_flip", quote: "NARRATIVE:   INDICES - Rate-Cut Hopes" }, { digest }).verified).toBe(true); // case and whitespace do not matter
    expect(v({ kind: "narrative_flip", quote: "safe haven bid - steady" }, { digest }).verified).toBe(false); // another group, and steady
    expect(v({ kind: "narrative_flip", quote: "safe haven bid" }, { digest, order: { ...long, asset: "xyz:GOLD" } }).verified).toBe(false); // the group fits, the status is steady
  });
  test("a made-up quote, a headline line, an empty quote or no digest is unverified", () => {
    expect(v({ kind: "narrative_flip", quote: "yields spike" }, { digest }).verified).toBe(false);
    expect(v({ kind: "narrative_flip", quote: "CPI hot" }, { digest }).verified).toBe(false); // a headline, not a NARRATIVE line
    expect(v({ kind: "narrative_flip", quote: "  " }, { digest }).verified).toBe(false);
    expect(v({ kind: "narrative_flip", quote: "rate-cut hopes" }).verified).toBe(false);
  });
});

test("other is never verified", () => {
  const r = v({ kind: "other", text: "the thesis moved on" });
  expect(r.verified).toBe(false);
  expect(r.detail).toContain("cannot be checked");
});

describe("reviewInput", () => {
  const text = reviewInput({ order: long, mid: 7000, grounds: { kind: "other", text: "moved on" }, detail: "free-text grounds cannot be checked by code", reason: "tidy up", thesis: "T".repeat(5000), digest: "x\nNARRATIVE: indices - a - steady\n NARRATIVE: gold - b - fading\ny" });
  test("holds the order, mid, distance, grounds, verifier detail, reason, capped thesis and the NARRATIVE lines", () => {
    expect(text).toContain("xyz:SP500 long resting entry at 6990, rung 2");
    expect(text).toContain("Mid: 7000; distance from the mid: 0.143%");
    expect(text).toContain('{"kind":"other","text":"moved on"}');
    expect(text).toContain("free-text grounds cannot be checked by code");
    expect(text).toContain("Reason text: tidy up");
    expect(text).toContain("T".repeat(3000));
    expect(text).not.toContain("T".repeat(3001));
    expect(text).toContain("NARRATIVE: indices - a - steady\nNARRATIVE: gold - b - fading");
    expect(text).not.toContain("\ny");
  });
  test("an unknown mid and no rung read as such", () => {
    const t = reviewInput({ order: { ...long, rung: null }, mid: undefined, grounds: undefined, detail: "d", reason: "r", thesis: "", digest: null });
    expect(t).toContain("rung none recorded");
    expect(t).toContain("Mid: unknown; distance from the mid: unknown");
    expect(t).toContain("(none)");
  });
});

describe("parseVerdict", () => {
  test("reads a JSON verdict, also inside fences or prose, and caps the objection", () => {
    expect(parseVerdict('{"verdict": "valid", "objection": ""}')).toEqual({ verdict: "valid", objection: "" });
    expect(parseVerdict('```json\n{"verdict":"invalid","objection":"name the level"}\n```')).toEqual({ verdict: "invalid", objection: "name the level" });
    expect(parseVerdict('Here: {"verdict":"valid"} done')).toEqual({ verdict: "valid", objection: "" });
    expect(parseVerdict(JSON.stringify({ verdict: "invalid", objection: "x".repeat(500) }))!.objection).toHaveLength(300);
  });
  test("anything unreadable is null", () => {
    for (const bad of ["", "valid", "{}", '{"verdict":"maybe"}', '{"verdict":"valid"', "{not json}", '{"verdict":1}', "} {"]) expect(parseVerdict(bad)).toBeNull();
  });
});
