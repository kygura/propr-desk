import { describe, expect, test } from "bun:test";
import { pickRung } from "./rung";
import type { RaceStanding } from "./race";
import type { Factor } from "./confidence";

const f = (...ok: Factor[]) => Object.fromEntries((["level", "catalyst", "htf", "narrative", "rr"] as const).map((k) => [k, { ok: ok.includes(k) }])) as Record<Factor, { ok: boolean }>;
const o = (...pnl: number[]) => pnl.map((p) => ({ pnl: p * 500 })); // newest first; +1 / -1 = a $500 win / loss on a $10K account
const stand = (over: Partial<RaceStanding> = {}): RaceStanding => ({ rank: 30, realizedPnl: 1000, nextCheckpoint: 10, gapToNext: 5000, hoursLeft: 100, ...over });
const pick = (score: number, factors = f(), outcomes = o(), standing: RaceStanding | null = null, equity = 10_000, asset?: string) => pickRung({ score, factors, outcomes, standing, equity, asset });

describe("pickRung", () => {
  test("a breakeven close (under 0.1% of equity) is neither a win nor a loss", () => {
    const be = [{ pnl: 3 }, { pnl: -2 }];
    expect(pickRung({ score: 4, factors: f("catalyst"), outcomes: [...be, { pnl: -500 }, { pnl: -500 }], standing: null, equity: 10_000 }).steps).toEqual(["base 4/5 -> R3"]);
    expect(pickRung({ score: 4, factors: f("catalyst"), outcomes: [be[0]!, { pnl: 500 }], standing: null, equity: 10_000 }).steps).toContain("+1 win streak 1");
  });

  test("base rung from the score: 2 or less R1, 3 R2, 4 R3, 5 R4", () => {
    expect([0, 2, 3, 4, 5].map((s) => pick(s).rung)).toEqual([1, 1, 2, 3, 4]);
    expect(pick(4).steps).toEqual(["base 4/5 -> R3"]);
  });

  test("+1 only when both the catalyst and 3R points hold", () => {
    expect(pick(4, f("catalyst", "rr")).rung).toBe(4);
    expect(pick(4, f("catalyst", "rr")).steps).toContain("+1 catalyst and 3R");
    expect(pick(4, f("catalyst")).rung).toBe(3);
    expect(pick(4, f("rr")).rung).toBe(3);
  });

  test("a win streak adds one per win, at most two, counted from the newest outcome", () => {
    expect(pick(3, f("catalyst"), o(5)).rung).toBe(3);
    expect(pick(3, f("catalyst"), o(5, 1)).rung).toBe(4);
    expect(pick(3, f("catalyst"), o(5, 1, 9, 2)).rung).toBe(4);
    expect(pick(3, f("rr"), o(5, 1)).steps).toContain("+2 win streak 2");
    expect(pick(3, f("catalyst"), o(-1, 5, 6)).rung).toBe(2); // the newest was a loss: no streak
    expect(pick(3, f("catalyst"), o(0, 5)).rung).toBe(3); // a flat close is skipped: the win before it still counts
  });

  test("the win bonus needs a score of 3 and the catalyst or 3R point", () => {
    expect(pick(2, f("catalyst"), o(5, 5)).rung).toBe(1);
    expect(pick(3, f("level", "htf", "narrative"), o(5, 5)).rung).toBe(2);
    expect(pick(3, f("level", "htf", "narrative"), o(5, 5)).steps).toEqual(["base 3/5 -> R2"]);
  });

  test("losses never lower the rung", () => {
    expect(pick(4, f(), o(-1, -1)).rung).toBe(3);
    expect(pick(4, f(), o(-1, -1, -1, -1, -1)).rung).toBe(3);
    expect(pick(4, f(), o(-1, -1)).steps).toEqual(["base 4/5 -> R3"]);
    expect(pick(4, f(), o(-1, -1)).steps.join()).not.toContain("two losses");
  });

  test("goal: +1 behind the prize line in the last 48h, also after losses", () => {
    expect(pick(3, f(), o(), stand({ rank: 120, hoursLeft: 40 })).rung).toBe(3);
    expect(pick(3, f(), o(), stand({ rank: 120, hoursLeft: 50 })).rung).toBe(2);
    expect(pick(3, f(), o(), stand({ rank: 55, hoursLeft: 40 })).rung).toBe(2); // #55 is inside the prize zone
    expect(pick(3, f(), o(-1, -1), stand({ rank: 120, hoursLeft: 40 })).rung).toBe(3); // losses do not cancel it
  });

  test("index focus: +1 for the S&P 500 and the Nasdaq 100, not for gold or oil or no asset", () => {
    for (const asset of ["xyz:SP500", "xyz:XYZ100"]) {
      const r = pick(3, f(), o(), null, 10_000, asset);
      expect(r.rung).toBe(3);
      expect(r.steps).toEqual(["base 3/5 -> R2", "+1 index focus"]);
    }
    for (const asset of ["xyz:GOLD", "xyz:CL", "xyz:BRENTOIL", undefined]) {
      const r = pick(3, f(), o(), null, 10_000, asset);
      expect(r.rung).toBe(2);
      expect(r.steps).toEqual(["base 3/5 -> R2"]);
    }
    expect(pick(5, f("catalyst", "rr"), o(5, 5), null, 10_000, "xyz:SP500").steps.at(-1)).toBe("clamped to R5"); // 4 + 1 + 2 + 1 = 8
  });

  test("goal: -1 inside the prize zone in the last 24h, unless the next checkpoint is within a quarter of equity", () => {
    expect(pick(4, f(), o(), stand({ rank: 30, hoursLeft: 20, gapToNext: 5000 })).rung).toBe(2);
    expect(pick(4, f(), o(), stand({ rank: 30, hoursLeft: 30, gapToNext: 5000 })).rung).toBe(3);
    expect(pick(4, f(), o(), stand({ rank: 30, hoursLeft: 20, gapToNext: 2500 })).rung).toBe(3); // exactly 25% of 10K: in reach
    expect(pick(4, f(), o(), stand({ rank: 30, hoursLeft: 20, gapToNext: 2501 })).rung).toBe(2);
    expect(pick(4, f(), o(), stand({ rank: 1, hoursLeft: 20, nextCheckpoint: null, gapToNext: null })).rung).toBe(2); // nothing above us to reach
    expect(pick(4, f(), o(), stand({ rank: 30, hoursLeft: 20, gapToNext: null })).rung).toBe(2); // the line is not on the board
  });

  test("no standing, no goal step", () => {
    expect(pick(4, f(), o(), null).steps).toEqual(["base 4/5 -> R3"]);
  });

  test("the steps stack and the result is clamped to 1..5", () => {
    const top = pick(5, f("catalyst", "rr"), o(5, 5, 5), stand({ rank: 120, hoursLeft: 10 }));
    expect(top.rung).toBe(5);
    expect(top.steps).toEqual(["base 5/5 -> R4", "+1 catalyst and 3R", "+2 win streak 3", expect.stringContaining("+1 behind the prize line"), "clamped to R5"]);
    const bottom = pick(1, f(), o(-1, -1), stand({ rank: 30, hoursLeft: 10 }));
    expect(bottom.rung).toBe(1);
    expect(bottom.steps.at(-1)).toBe("clamped to R1");
  });
});
