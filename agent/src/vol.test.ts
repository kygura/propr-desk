import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Candle } from "../../backend/src/candles";
import { createLedger } from "./budget";
import { decide } from "./decide";
import { reviewParams } from "./requests";
import { triggers } from "./screen";
import { classifyWake } from "./wake";
import { createDutyRun, dutiesOf, dutyBlocks, heldSide, parseReview, reviewInput, volFollowUp, volSignals, volWake, volsOf, type Duty, type FollowUp } from "./vol";

const H = 3_600_000, MIN = 60_000;
const SP = "xyz:SP500" as const;
const T0 = Date.UTC(2026, 11, 3, 0, 0);
/** 30 flat hourly candles (range 10, so ATR14 = 10, 24h high 105, low 95), then `last` as the closed candle just before `now`. */
const series = (last: Partial<Candle>, n = 30): Candle[] => [
  ...Array.from({ length: n }, (_, i) => ({ t: T0 + i * H, o: 100, h: 105, l: 95, c: 100 })),
  { t: T0 + n * H, o: 100, h: 105, l: 95, c: 100, ...last },
];
const NOW = T0 + 31 * H + 5 * MIN; // the last candle closed 5 minutes ago
const base = { asset: SP, now: NOW, k: 1.8, lastFiredAt: null, cooldownMin: 60 };

test("a closed 1h candle with a range of k x ATR14 or more fires, and the reason carries the numbers", () => {
  const s = volSignals({ ...base, closed1h: series({ h: 125, l: 95, c: 104 }) })!;
  expect(s.dir).toBe("up");
  expect(s.reason).toBe("1h range 30.00 is 3.0 x the ATR14 10.00 (limit 1.8 x)");
  expect(volSignals({ ...base, closed1h: series({ o: 100, h: 105, l: 75, c: 96 }) })!.dir).toBe("down"); // a bar that closed lower
});

test("below the threshold it stays silent, and so does a series that is too short", () => {
  expect(volSignals({ ...base, closed1h: series({ h: 112, l: 95, c: 104 }) })).toBeNull(); // 1.7 x ATR
  expect(volSignals({ ...base, closed1h: series({ h: 125, l: 95, c: 104 }, 10) })).toBeNull(); // no ATR14 yet
});

test("a close outside the high / low of the 24 candles before it fires, both ways", () => {
  const up = volSignals({ ...base, closed1h: series({ o: 100, h: 107, l: 100, c: 106 }) })!;
  expect(up).toMatchObject({ dir: "up", reason: "1h close 106 broke above the 24h high 105" });
  const down = volSignals({ ...base, closed1h: series({ o: 100, h: 100, l: 93, c: 94 }) })!;
  expect(down).toMatchObject({ dir: "down", reason: "1h close 94 broke below the 24h low 95" });
  expect(volSignals({ ...base, closed1h: series({ h: 105, l: 99, c: 105 }) })).toBeNull(); // at the high is not through it
});

test("cooldown per asset, and one candle is never served twice", () => {
  const closed1h = series({ h: 125, l: 95, c: 104 });
  expect(volSignals({ ...base, closed1h, lastFiredAt: NOW - 10 * MIN })).toBeNull(); // cooling down
  expect(volSignals({ ...base, closed1h, cooldownMin: 15, now: NOW + 20 * MIN, lastFiredAt: NOW - 4 * MIN })).toBeNull(); // cooled, but a firing already followed this candle (a restart)
  expect(volSignals({ ...base, closed1h, lastFiredAt: T0 + 31 * H - 3 * H })).not.toBeNull(); // the last firing predates the candle
});

test("the wake text reads back, two assets and a plain move wake side by side", () => {
  const w = [volWake({ asset: SP, dir: "up", reason: "r1" }), "GOLD +0.9% in 10m", volWake({ asset: "xyz:CL", dir: "down", reason: "r2; r3" })].join(" | ");
  expect(classifyWake(w).map((x) => x.kind)).toEqual(["vol", "move", "vol"]);
  expect(volsOf(w)).toEqual([{ asset: SP, dir: "up", reason: "r1" }, { asset: "xyz:CL", dir: "down", reason: "r2; r3" }]);
});

test("a vol wake is a HARD trigger for the senior: not dropped in an ok budget, held off at 80%, dropped by the hourly cap", () => {
  const i = { wake: volWake({ asset: SP, dir: "up", reason: "r" }), mode: "ok" as const, stale: [], lastEscalationAt: NOW - 1000, now: NOW, maxQuietHours: 2, nearPct: 0.15 };
  const t = triggers(i);
  expect(t).toMatchObject([{ tier: "hard", kind: "vol", asset: SP }]);
  expect(triggers({ ...i, mode: "restricted" })).toEqual([]);
  const gate = { fire: [], waiting: [] };
  expect(decide({ triggers: t, mode: "ok", escalationTimes: [], now: NOW, maxPerHour: 20, gate })).toMatchObject({ tier: "senior" });
  expect(decide({ triggers: t, mode: "ok", escalationTimes: Array(20).fill(NOW), now: NOW, maxPerHour: 20, gate })).toMatchObject({ tier: null, dropped: "cap" });
});

test("the ledger keeps the last firing per asset over a restart and midnight", () => {
  const f = join(mkdtempSync(join(tmpdir(), "vol-")), "spend.json");
  let now = Date.UTC(2026, 11, 3, 23, 30);
  createLedger(f, () => now).markVol("xyz:CL");
  now += 2 * H;
  expect(createLedger(f, () => now).state.volFiredAt).toEqual({ "xyz:CL": Date.UTC(2026, 11, 3, 23, 30) });
});

const EVENT = "event T-90: US CPI (indices, gold) at 2026-12-10T13:30Z";
test("a T-90 event wake gives one duty per asset of its markets, and one block listing them", () => {
  const d = dutiesOf(EVENT);
  expect(d.map((x) => [x.trigger, x.asset])).toEqual([["event", "xyz:SP500"], ["event", "xyz:XYZ100"], ["event", "xyz:GOLD"]]);
  expect(dutyBlocks(d)).toEqual([expect.stringContaining("EVENT T-90: US CPI (indices, gold) at 2026-12-10T13:30Z. A plan is required before the T-30 blackout")]);
  expect(dutyBlocks(d)[0]).toContain("Assets in scope: xyz:SP500, xyz:XYZ100, xyz:GOLD.");
  expect(dutiesOf("event T+10: US CPI (indices) was due 2026-12-10T13:30Z")).toEqual([]); // only the plan phase obliges
  const both = dutiesOf(`${EVENT} | ${volWake({ asset: SP, dir: "up", reason: "r" })}`);
  expect(both.filter((x) => x.asset === SP).map((x) => x.trigger)).toEqual(["vol", "event"]);
  expect(dutyBlocks(both)[0]).toContain("VOLATILITY on xyz:SP500 (move up): r. A decision is required: open an entry on xyz:SP500 (any mode, the normal rules apply) or call decline_required with trigger vol");
});

test("held: a position or resting entry on the asset, on the side when one is given", () => {
  const book = { positions: [{ asset: SP, positionSide: "long" }], orders: [{ asset: "xyz:GOLD", type: "limit", side: "sell", reduceOnly: false }, { asset: "xyz:CL", type: "stop_market", side: "sell", reduceOnly: true }] } as any;
  expect(heldSide(book, SP, "long")).toBe(true);
  expect(heldSide(book, SP, "short")).toBe(false);
  expect(heldSide(book, "xyz:GOLD", "short")).toBe(true);
  expect(heldSide(book, "xyz:GOLD", null)).toBe(true);
  expect(heldSide(book, "xyz:CL", null)).toBe(false); // a stop is not an entry
});

test("the reviewer's verdict is parsed; text around it is fine, junk is null, the objection is cut to 300", () => {
  expect(parseReview('{"verdict":"invalid","objection":"market quiet is no blocker"}')).toEqual({ verdict: "invalid", objection: "market quiet is no blocker" });
  expect(parseReview('Here: {"verdict":"valid"} done')).toEqual({ verdict: "valid", objection: "" });
  expect(parseReview("no json")).toBeNull();
  expect(parseReview('{"verdict":"maybe"}')).toBeNull();
  expect(parseReview(`{"verdict":"invalid","objection":"${"x".repeat(400)}"}`)!.objection).toHaveLength(300);
});

test("the review call is on the given model with no tools and a small cap, and its input holds what the brief lists", () => {
  const p = reviewParams("claude-sonnet-5-5", "input");
  expect(p).toMatchObject({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "input" }] });
  expect(p.max_tokens).toBeLessThanOrEqual(2000);
  expect("tools" in p).toBe(false);
  const duty: Duty = { trigger: "vol", asset: SP, dir: "up", reason: "r" };
  const inp = reviewInput({ duty, decline: { check: "no_valid_level", detail: "nothing near", verified: false }, levels: "| 7000 |", bias: "BIAS flat", book: "no position", race: "Race: #90" });
  for (const part of ["VOLATILITY on xyz:SP500", "UNVERIFIED", "nothing near", "| 7000 |", "BIAS flat", "no position", "Race: #90"]) expect(inp).toContain(part);
  expect(reviewInput({ duty, decline: null, levels: "", bias: "", book: "", race: "" })).toContain("no decision");
});

// --- the follow-up flow ---------------------------------------------------------------------------------------------------
const vduty = (asset: Duty["asset"] = SP): Duty => ({ trigger: "vol", asset, dir: "up", reason: "r" });
const eduty = (asset: Duty["asset"] = SP): Duty => ({ trigger: "event", asset, reason: "US CPI (indices) at 2026-12-10T13:30Z" });
function flow(duties: Duty[], o: { answer?: string | Error; on?: boolean; budget?: boolean[]; after?: (r: ReturnType<typeof createDutyRun>) => void; before?: (r: ReturnType<typeof createDutyRun>) => void } = {}) {
  const run = createDutyRun(duties), log: string[] = [], reruns: string[] = [], reviewed: string[] = [];
  const budget = [...(o.budget ?? [])];
  o.before?.(run);
  const d: FollowUp = {
    run, on: o.on ?? true, journal: (l) => void log.push(l), budgetOk: () => budget.shift() ?? true,
    review: async (x) => { reviewed.push(`${x.trigger} ${x.asset}`); if (o.answer instanceof Error) throw o.answer; return o.answer ?? '{"verdict":"valid"}'; },
    rerun: async (p) => { reruns.push(p); o.after?.(run); },
  };
  return { run, log, reruns, reviewed, go: () => volFollowUp(d) };
}
const INVALID = '{"verdict":"invalid","objection":"quiet market is not a blocker"}';

test("ignored -> the reviewer rejects -> one re-run with the objection in front; its outcome is journaled", async () => {
  const f = flow([vduty()], { answer: INVALID, after: (r) => r.entered.add(SP) });
  await f.go();
  expect(f.reviewed).toEqual(["vol xyz:SP500"]);
  expect(f.reruns).toHaveLength(1);
  expect(f.reruns[0]).toStartWith("REVIEW: your refusal on xyz:SP500 was rejected: quiet market is not a blocker. Open an entry or decline with a different check.");
  expect(f.log).toEqual(["VOL xyz:SP500 ignored", "VOL REVIEW xyz:SP500 invalid: quiet market is not a blocker", "VOL xyz:SP500 entered (after review)"]);
});

test("a declined, code-verified check is not reviewed; neither is an entry", async () => {
  const f = flow([vduty(), vduty("xyz:GOLD")], { before: (r) => { r.declined.set("vol|xyz:SP500", { check: "blackout", detail: "CPI", verified: true }); r.entered.add("xyz:GOLD"); } });
  await f.go();
  expect(f.reviewed).toEqual([]);
  expect(f.reruns).toEqual([]);
  expect(f.log).toEqual(["VOL xyz:SP500 declined", "VOL xyz:GOLD entered"]);
});

test("an unverified decline is reviewed; an unreadable answer or a failed call counts as valid, journaled, no re-run", async () => {
  const set = (r: ReturnType<typeof createDutyRun>) => r.declined.set("vol|xyz:SP500", { check: "no_valid_level", detail: "no level", verified: false });
  const bad = flow([vduty()], { answer: "I think it is fine", before: set });
  await bad.go();
  expect(bad.log).toEqual(["VOL xyz:SP500 declined", "VOL REVIEW xyz:SP500 valid: unreadable answer, counted as valid"]);
  expect(bad.reruns).toEqual([]);
  const down = flow([vduty()], { answer: new Error("overloaded"), before: set });
  await down.go();
  expect(down.log[1]).toBe("VOL REVIEW xyz:SP500 valid: review failed (overloaded), counted as valid");
  expect(down.reruns).toEqual([]);
});

test("several rejected refusals share ONE re-run; the reviewer is off with volReview false; the budget can stop the review or the re-run", async () => {
  const two = flow([vduty(), vduty("xyz:CL")], { answer: INVALID });
  await two.go();
  expect(two.reruns).toHaveLength(1);
  expect(two.reruns[0]!.match(/REVIEW: your refusal/g)).toHaveLength(2);
  const off = flow([vduty()], { on: false });
  await off.go();
  expect(off.log).toEqual(["VOL xyz:SP500 ignored"]);
  expect(off.reviewed).toEqual([]);
  const noReview = flow([vduty()], { budget: [false] });
  await noReview.go();
  expect(noReview.log.at(-1)).toContain("REVIEW skipped");
  expect(noReview.reviewed).toEqual([]);
  const noRerun = flow([vduty()], { answer: INVALID, budget: [true, false] });
  await noRerun.go();
  expect(noRerun.log.at(-1)).toBe("re-run skipped: the budget does not allow a senior call");
  expect(noRerun.reruns).toEqual([]);
});

test("event duty: a pre wake with no plan -> review -> one re-run; a plan (placed or already standing) is not reviewed", async () => {
  const ignored = flow([eduty()], { answer: INVALID, after: (r) => r.entered.add(SP) });
  await ignored.go();
  expect(ignored.log).toEqual(["EVENT xyz:SP500 ignored", "EVENT REVIEW xyz:SP500 invalid: quiet market is not a blocker", "EVENT xyz:SP500 positioned (after review)"]);
  expect(ignored.reruns[0]).toContain("Place the plan or decline with a different check.");
  const placed = flow([eduty(), eduty("xyz:GOLD")], { before: (r) => { r.entered.add(SP); r.standing.add("xyz:GOLD"); } });
  await placed.go();
  expect(placed.log).toEqual(["EVENT xyz:SP500 positioned", "EVENT xyz:GOLD positioned"]);
  expect(placed.reviewed).toEqual([]);
});

test("a vol duty and an event duty on one asset keep separate declines", async () => {
  const f = flow([vduty(), eduty()], { before: (r) => r.declined.set("event|xyz:SP500", { check: "blackout", detail: "x", verified: true }) });
  await f.go();
  expect(f.log).toEqual(["VOL xyz:SP500 ignored", "EVENT xyz:SP500 declined", "VOL REVIEW xyz:SP500 valid: "]);
});
