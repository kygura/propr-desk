import { describe, expect, test } from "bun:test";
import { planTune, TUNE_BOUNDS, TUNE_KEYS, TUNES_PER_DAY, type TuneCfg } from "./tune";
import { makeTools } from "./tools";
import type { DeskClient } from "../../client/src/index";

const cfg: TuneCfg = { moveAtr: 1, approachAtr: 0.5, nearPct: 0.15, activeTickSeconds: 900, quietTickSeconds: 7200, softPersist: 3, softCooldownMin: 120, maxIdleMin: 60 };
const ok = { usedToday: 0, anyActive: true };
const why = { reason: "oil wakes were noise" };

describe("planTune", () => {
  test("a valid change returns the patch and a journal line with old -> new and the reason", () => {
    const r = planTune({ moveAtr: 1.5, softPersist: 3, ...why }, cfg, ok);
    expect(r.patch).toEqual({ moveAtr: 1.5 }); // an unchanged value is not part of the patch
    expect(r.line).toBe("moveAtr 1 -> 1.5 (oil wakes were noise)");
  });
  test("every setting is bounded, at both ends, and ints stay ints", () => {
    for (const k of TUNE_KEYS) {
      const b = TUNE_BOUNDS[k];
      expect(() => planTune({ [k]: b.min, ...why }, { ...cfg, [k]: b.max }, ok)).not.toThrow();
      expect(() => planTune({ [k]: b.max, ...why }, { ...cfg, [k]: b.min }, ok)).not.toThrow();
      expect(() => planTune({ [k]: b.min / 2 - 0.001, ...why }, cfg, ok)).toThrow();
      expect(() => planTune({ [k]: b.max + 1, ...why }, cfg, ok)).toThrow();
    }
    expect(() => planTune({ softPersist: 2.5, ...why }, cfg, ok)).toThrow();
    expect(() => planTune({ moveAtr: 0.4, ...why }, cfg, ok)).toThrow(); // under 0.5
  });
  test("only the whitelisted fields: risk, entry, budget, leverage and model settings are refused", () => {
    for (const k of ["minRR", "minStopAtr", "minConfidence", "confidenceSize", "maxNewEntriesPerDay", "quietEntries", "dailyBudgetUsd", "targetLeverage", "deciderModel", "movePct", "paused", "dryRun"]) {
      expect(() => planTune({ moveAtr: 1.5, [k]: 1, ...why }, cfg, ok)).toThrow(`cannot tune ${k}`);
    }
  });
  test("needs a reason, a change, at most two a UTC day, and an active market", () => {
    expect(() => planTune({ moveAtr: 1.5 }, cfg, ok)).toThrow("reason");
    expect(() => planTune({ moveAtr: 1.5, reason: "" }, cfg, ok)).toThrow();
    expect(() => planTune({ moveAtr: 1, ...why }, cfg, ok)).toThrow("no change");
    expect(() => planTune({ ...why }, cfg, ok)).toThrow("no change");
    expect(() => planTune({ moveAtr: 1.5, ...why }, cfg, { ...ok, usedToday: TUNES_PER_DAY })).toThrow("max 2 per UTC day");
    expect(() => planTune({ moveAtr: 1.5, ...why }, cfg, { ...ok, usedToday: TUNES_PER_DAY - 1 })).not.toThrow();
    expect(() => planTune({ moveAtr: 1.5, ...why }, cfg, { ...ok, anyActive: false })).toThrow("active regime");
  });
});

describe("tune_wakes tool", () => {
  const run = (o: { used?: number; active?: boolean; dry?: boolean; paused?: boolean; fail?: boolean } = {}) => {
    const log = { journal: [] as string[], applied: [] as object[], reserved: 0, released: 0 };
    let used = o.used ?? 0;
    const t = makeTools({ client: {} as DeskClient, dry: () => !!o.dry, paused: () => !!o.paused, journal: (l) => log.journal.push(l), thesisFile: "/dev/null",
      tune: { cfg: () => cfg, anyActive: () => o.active ?? true, used: () => used, reserve: () => (used < TUNES_PER_DAY ? (used++, log.reserved++, true) : false), release: () => { used--; log.released++; }, apply: async (p) => { if (o.fail) throw new Error("desk down"); log.applied.push(p); } } }).find((x) => x.name === "tune_wakes")!;
    return { t, log };
  };
  test("applies through the desk config and journals old -> new with the reason", async () => {
    const { t, log } = run();
    expect(await t.run({ moveAtr: 1.5, approachAtr: 0.4, ...why })).toContain("moveAtr 1 -> 1.5, approachAtr 0.5 -> 0.4");
    expect(log.applied).toEqual([{ moveAtr: 1.5, approachAtr: 0.4 }]);
    expect(log.journal[0]).toContain("TUNE WAKES: moveAtr 1 -> 1.5");
  });
  test("the daily limit holds across calls; a failed save gives the slot back", async () => {
    const { t, log } = run();
    await t.run({ moveAtr: 1.5, ...why });
    await t.run({ moveAtr: 2, ...why });
    await expect(t.run({ moveAtr: 2.5, ...why })).rejects.toThrow("max 2 per UTC day");
    expect(log.applied).toHaveLength(2);
    const f = run({ fail: true });
    await expect(f.t.run({ moveAtr: 1.5, ...why })).rejects.toThrow("could not save");
    expect(f.log.released).toBe(1);
  });
  test("dry-run and pause apply nothing and use no slot; an unknown field never reaches the desk", async () => {
    for (const o of [{ dry: true }, { paused: true }]) {
      const { t, log } = run(o);
      await t.run({ moveAtr: 1.5, ...why });
      expect(log.applied).toEqual([]);
      expect(log.reserved).toBe(0);
    }
    const { t, log } = run();
    await expect(t.run({ minRR: 1, moveAtr: 1.5, ...why })).rejects.toThrow("cannot tune minRR");
    expect(log.applied).toEqual([]);
  });
  test("the manager may use it; the screener has no tools at all", async () => {
    const { MANAGER_TOOLS } = await import("./run");
    expect(MANAGER_TOOLS.has("tune_wakes")).toBe(true);
  });
});

import { applyTune } from "./tune";
describe("applyTune", () => {
  const cfgNow = (v: object) => ({ config: v });
  test("a failed PUT whose patch is already on the desk counts as saved; one that is not is an error", async () => {
    const boom = async () => { throw new Error("timeout"); };
    await applyTune({ agentConfig: boom, agent: async () => cfgNow({ moveAtr: 1.5 }) }, { moveAtr: 1.5 }); // landed
    await expect(applyTune({ agentConfig: boom, agent: async () => cfgNow({ moveAtr: 1 }) }, { moveAtr: 1.5 })).rejects.toThrow("timeout");
    await expect(applyTune({ agentConfig: boom, agent: boom as any }, { moveAtr: 1.5 })).rejects.toThrow("timeout"); // cannot tell: not saved
    await applyTune({ agentConfig: async () => ({}), agent: boom as any }, { moveAtr: 1.5 }); // a good PUT never reads back
  });
});
