import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Leaderboard, Standing } from "../../backend/src/propr";
import { createLedger } from "./budget";
import { decide } from "./decide";
import { COMP_END, COMP_START, createRace, dueRace, linePace, linesOf, observedPace, projectLine, renderRace, requiredPerDay, type Sample } from "./race";
import { triggers } from "./screen";
import { classifyWake } from "./wake";

const H = 3_600_000, DAY = 24 * H;
const T = Date.UTC(2026, 11, 2, 12, 0); // Dec 2, 12:00Z: 2d 21.5h into the race
const row = (rank: number, realizedPnl: number, o: Partial<Standing> = {}): Standing => ({ rank, username: `u${rank}`, realizedPnl, unrealizedPnl: 0, equity: 50_000 + realizedPnl, marginUsed: 0, ...o });
const rows = (scale = 1) => Array.from({ length: 60 }, (_, i) => row(i + 1, Math.round((60_000 - i * 600) * scale)));
const board = (scale = 1, me: Standing | null = { ...row(812, 450), unrealizedPnl: -30 }): Leaderboard => ({ total: 3665, snapshotAt: "x", rows: rows(scale), me });

test("linesOf picks the cutoff ranks", () => {
  expect(linesOf(rows())).toEqual({ 1: 60_000, 3: 58_800, 10: 54_600, 20: 48_600, 55: 27_600 });
  expect(linesOf([row(1, 5)])).toEqual({ 1: 5 });
});

test("observed pace needs 3h of history and uses the last day; the average since the start is the fallback", () => {
  const h: Sample[] = [{ t: T - 2 * H, lines: { 55: 20_000 } }, { t: T, lines: { 55: 21_000 } }];
  expect(observedPace(h, 55)).toBeNull();
  expect(linePace(h, 55, 21_000, T)).toEqual({ perDay: 21_000 / ((T - COMP_START) / DAY), basis: "average" });
  const long: Sample[] = [{ t: T - 30 * H, lines: { 55: 0 } }, { t: T - 12 * H, lines: { 55: 10_000 } }, { t: T, lines: { 55: 11_200 } }];
  expect(observedPace(long, 55)).toBeCloseTo(((11_200 - 10_000) / 12) * 24, 6); // the 30h-old sample is outside the 24h window
  expect(linePace(long, 55, 11_200, T)?.basis).toBe("observed");
  expect(linePace([], 55, 100, COMP_START)).toBeNull(); // the race has not started
});

test("projection and required pace", () => {
  expect(projectLine(20_000, 2_000, COMP_END - 2 * DAY)).toBe(24_000);
  expect(projectLine(20_000, 2_000, COMP_END + DAY)).toBe(20_000);
  expect(requiredPerDay(1_000, 25_000, COMP_END - 4 * DAY)).toBe(6_000);
  expect(requiredPerDay(30_000, 25_000, COMP_END - DAY)).toBe(0);
  expect(requiredPerDay(0, 1, COMP_END)).toBeNull();
});

test("the block: time left, rank, cutoffs, gaps, projected line and the pace we need", () => {
  const t = renderRace({ now: T, board: board(), fetchedAt: T - 20 * 60_000, history: [] });
  const el = (T - COMP_START) / DAY, pace = 27_600 / el, proj = 27_600 + pace * ((COMP_END - T) / DAY);
  const need = (proj - 450) / ((COMP_END - T) / DAY);
  expect(t).toContain("standings pulled 11:40Z, 20m old");
  expect(t).toContain("Time left 5d 11h (ends 2026-12-07T23:59Z). Us: #812 of 3665, realized +$450, unrealized -$30.");
  expect(t).toContain("#1 +$60.0K | #3 +$58.8K | #10 +$54.6K | #20 +$48.6K | #55 +$27.6K");
  expect(t).toContain(`#55 line rising ~+$${(pace / 1e3).toFixed(1)}K/day (average since the start)`);
  const k = (n: number) => `+$${(n / 1e3).toFixed(1)}K`;
  expect(t).toContain(`Gap: ${k(27_600 - 450)} to #55, ${k(54_600 - 450)} to #10, ${k(58_800 - 450)} to #3, ${k(60_000 - 450)} to #1.`);
  expect(t).toContain(`Straight-line estimate of each line at the end, if it keeps its pace: #55 ~${k(proj)} (we need ~${k(need)}/day) | #10 `);
  expect(t).toContain("Target: #1.");
  expect(t.split("\n").length).toBeLessThanOrEqual(7);
  expect(t).not.toContain("urn:");
});

test("the block shows what the top 10 carry, at most three names, and an unranked us", () => {
  const rs = rows().map((r) => (r.rank <= 10 ? { ...r, unrealizedPnl: r.rank === 2 ? 4_000 : -r.rank * 10, marginUsed: r.equity * 0.5 } : r));
  const t = renderRace({ now: T, board: { ...board(), rows: rs, me: null }, fetchedAt: T, history: [] });
  expect(t).toContain("Us: not on the board yet.");
  expect(t).toContain("Top 10 carry +$3.47K unrealized");
  expect(t).toContain("margin used averages 50% of equity");
  expect(t).toContain("u2 #2 +$4.00K (margin 50% of equity)");
  expect(t.split("Largest open: ")[1]!.split("; ")).toHaveLength(3);
});

test("cache: one pull per hour, the history grows, the observed pace shows once there is 3h of it", async () => {
  let now = T, n = 0;
  const r = createRace(async () => board(1 + n++ * 0.01), () => now);
  await r.block();
  now += 30 * 60_000;
  await r.block();
  expect(n).toBe(1);
  for (let i = 0; i < 4; i++) { now += H; await r.sample(); }
  expect(n).toBe(5);
  expect(await r.block()).toContain("(last day)");
});

test("standing: from the cached board only; the next checkpoint above us and the realized gap to its line", async () => {
  let now = T;
  const r = createRace(async () => board(1, row(30, 50_000)), () => now);
  expect(r.standing()).toBeNull(); // nothing pulled yet: standing never pulls
  await r.block();
  expect(r.standing()).toEqual({ rank: 30, realizedPnl: 50_000, nextCheckpoint: 10, gapToNext: 54_600 - 50_000, hoursLeft: (COMP_END - T) / H });
  now += 10 * H;
  expect(r.standing()!.hoursLeft).toBeCloseTo((COMP_END - T) / H - 10, 6);
  const behind = createRace(async () => board(1, row(812, 450)), () => now);
  await behind.block();
  expect(behind.standing()).toMatchObject({ rank: 812, nextCheckpoint: 55, gapToNext: 27_600 - 450 });
  const first = createRace(async () => board(1, row(1, 70_000)), () => now);
  await first.block();
  expect(first.standing()).toMatchObject({ rank: 1, nextCheckpoint: null, gapToNext: null });
  const none = createRace(async () => board(1, null), () => now);
  await none.block();
  expect(none.standing()).toBeNull(); // not on the board
});

test("a failed pull shows the last good snapshot with its age; with none it is unavailable; it retries after 5 min only", async () => {
  let now = T, fail = false, n = 0;
  const r = createRace(async () => { n++; if (fail) throw new Error("desk down"); return board(); }, () => now);
  fail = true;
  expect(await r.block()).toBe("race: unavailable (desk down)");
  now += 2 * 60_000;
  await r.block();
  expect(n).toBe(1); // inside the retry gap
  fail = false;
  now += 4 * 60_000;
  expect(await r.block()).toContain("Us: #812");
  fail = true;
  now += 2 * H;
  const stale = await r.block();
  expect(stale).toContain("2h 0m old, last refresh failed: desk down");
  expect(stale).toContain("Us: #812");
});

test("race review slots: every 4h UTC, valid for an hour, once, and never after the end", () => {
  const d = (h: number, m = 0, day = 3) => Date.UTC(2026, 11, day, h, m);
  expect(dueRace(d(8, 0), new Set()).map((x) => x.reason)).toEqual(["race review: 08:00Z standings check, re-plan against the leaders"]);
  expect(dueRace(d(8, 59), new Set())).toHaveLength(1);
  expect(dueRace(d(9, 0), new Set())).toEqual([]);
  expect(dueRace(d(7, 59), new Set())).toEqual([]);
  expect(dueRace(d(20, 10), new Set([`race|${d(20)}`]))).toEqual([]);
  expect(dueRace(COMP_END + 1, new Set())).toEqual([]);
  expect(dueRace(Date.UTC(2026, 10, 30, 0, 5), new Set())).toEqual([]); // before the start
});

test("the ledger hands the review out, retries it after 5 min until its tick completes, then never again", () => {
  const f = join(mkdtempSync(join(tmpdir(), "race-")), "spend.json");
  let now = Date.UTC(2026, 11, 3, 16, 5);
  const l = createLedger(f, () => now);
  const first = l.peekDue().filter((d) => d.reason.startsWith("race review"));
  expect(first).toHaveLength(1);
  expect(l.peekDue()).toEqual([]);
  now += 6 * 60_000;
  expect(l.peekDue().filter((d) => d.reason.startsWith("race review"))).toHaveLength(1); // a dropped wake comes round again
  l.markDone(first.map((d) => d.key));
  now += 6 * 60_000;
  expect(l.peekDue()).toEqual([]);
});

test("the review wake is a hard trigger for the senior, dropped by the hourly cap and the budget like any other", () => {
  const wake = "race review: 08:00Z standings check, re-plan against the leaders";
  expect(classifyWake(wake)).toEqual([{ kind: "race", text: wake }]);
  const base = { wake, mode: "ok" as const, stale: [], lastEscalationAt: T, now: T, maxQuietHours: 6, nearPct: 0.15 };
  const trig = triggers(base);
  expect(trig).toMatchObject([{ tier: "hard", kind: "race", reason: wake }]);
  const gate = { fire: [], waiting: [] };
  expect(decide({ triggers: trig, mode: "ok", escalationTimes: [], now: T, maxPerHour: 2, gate })).toMatchObject({ tier: "senior" });
  expect(decide({ triggers: trig, mode: "ok", escalationTimes: [T - 1, T - 2], now: T, maxPerHour: 2, gate })).toMatchObject({ tier: null, dropped: "cap" });
  expect(triggers({ ...base, mode: "restricted" })).toEqual([]); // from 80% of the budget only fills escalate
  expect(triggers({ ...base, mode: "exhausted" })).toEqual([]);
});
