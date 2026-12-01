import { expect, test } from "bun:test";
import { createLedger } from "./budget";
import { dueSessions, nextSessions, occurrences, SESSIONS, zonedToUtc } from "./sessions";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const utc = (y: number, m: number, d: number, hh = 0, mm = 0) => Date.UTC(y, m - 1, d, hh, mm);
const win = (id: string) => SESSIONS.find((w) => w.id === id)!;
const at = (id: string, day: number[], now: number) => occurrences(now).find((o) => o.window.id === id && new Date(o.t).getUTCDate() === day[2])!;

test("the table has the six windows with their local times, markets and zones", () => {
  expect(SESSIONS.map((w) => [w.id, w.tz, w.time])).toEqual([
    ["tokyo-open", "Asia/Tokyo", "09:00"], ["london-open", "Europe/London", "08:00"], ["us-open", "America/New_York", "09:30"],
    ["nymex-settle", "America/New_York", "14:30"], ["us-moc", "America/New_York", "15:50"], ["us-close", "America/New_York", "16:00"],
  ]);
  expect(win("nymex-settle").markets).toEqual(["xyz:CL", "xyz:BRENTOIL"]); // crude only
  expect(win("tokyo-open").markets).toEqual(["xyz:SP500", "xyz:XYZ100"]); // indices only
  expect(win("us-open").markets).toBeUndefined(); // all five
});

test("local wall time to UTC follows daylight saving: New York 09:30 is 14:30Z in winter and 13:30Z in summer", () => {
  expect(new Date(zonedToUtc(2026, 12, 3, 9, 30, "America/New_York")).toISOString()).toBe("2026-12-03T14:30:00.000Z");
  expect(new Date(zonedToUtc(2026, 7, 8, 9, 30, "America/New_York")).toISOString()).toBe("2026-07-08T13:30:00.000Z");
  expect(new Date(zonedToUtc(2026, 12, 3, 8, 0, "Europe/London")).toISOString()).toBe("2026-12-03T08:00:00.000Z"); // GMT
  expect(new Date(zonedToUtc(2026, 7, 8, 8, 0, "Europe/London")).toISOString()).toBe("2026-07-08T07:00:00.000Z"); // BST
  expect(new Date(zonedToUtc(2026, 12, 3, 9, 0, "Asia/Tokyo")).toISOString()).toBe("2026-12-03T00:00:00.000Z"); // no DST
  expect(new Date(zonedToUtc(2026, 7, 8, 9, 0, "Asia/Tokyo")).toISOString()).toBe("2026-07-08T00:00:00.000Z");
});

test("the days the clocks change land correctly (US 2026-03-08 and 2026-11-01, UK 2026-03-29 and 2026-10-25)", () => {
  expect(new Date(zonedToUtc(2026, 3, 6, 16, 0, "America/New_York")).toISOString()).toBe("2026-03-06T21:00:00.000Z"); // Friday before: EST
  expect(new Date(zonedToUtc(2026, 3, 9, 16, 0, "America/New_York")).toISOString()).toBe("2026-03-09T20:00:00.000Z"); // Monday after: EDT
  expect(new Date(zonedToUtc(2026, 10, 30, 16, 0, "America/New_York")).toISOString()).toBe("2026-10-30T20:00:00.000Z"); // EDT
  expect(new Date(zonedToUtc(2026, 11, 2, 16, 0, "America/New_York")).toISOString()).toBe("2026-11-02T21:00:00.000Z"); // EST
  expect(new Date(zonedToUtc(2026, 3, 30, 8, 0, "Europe/London")).toISOString()).toBe("2026-03-30T07:00:00.000Z");
  expect(new Date(zonedToUtc(2026, 10, 26, 8, 0, "Europe/London")).toISOString()).toBe("2026-10-26T08:00:00.000Z");
});

test("occurrences skip weekends in the local calendar", () => {
  const sat = occurrences(utc(2026, 12, 5, 12), SESSIONS, 2); // Saturday 5 Dec, plus Sunday: nothing, then Monday starts with Tokyo
  expect(sat.filter((o) => new Date(o.t).getUTCDay() === 6 || new Date(o.t).getUTCDay() === 0).length).toBe(0);
  expect(new Date(at("us-open", [2026, 12, 4], utc(2026, 12, 4, 12)).t).toISOString()).toBe("2026-12-04T14:30:00.000Z"); // Friday
});

test("pre and post wakes: T-90 and T+10 moments, once each", () => {
  const open = utc(2026, 12, 3, 14, 30); // US open, a Thursday in winter
  const none = new Set<string>();
  expect(dueSessions(open - 91 * 60_000, none).filter((d) => d.reason.includes("US cash open"))).toEqual([]);
  const pre = dueSessions(open - 90 * 60_000, none).filter((d) => d.reason.includes("US cash open"));
  expect(pre).toHaveLength(1);
  expect(pre[0]!.reason).toBe("session T-90: US cash open (all markets) at 2026-12-03T14:30Z");
  expect(dueSessions(open + 9 * 60_000, none).filter((d) => d.reason.includes("US cash open"))).toEqual([]); // not yet T+10
  const post = dueSessions(open + 10 * 60_000, none).filter((d) => d.reason.includes("US cash open"));
  expect(post.map((d) => d.reason)).toEqual(["session T+10: US cash open (all markets) was due 2026-12-03T14:30Z"]);
  expect(dueSessions(open + 61 * 60_000, none).filter((d) => d.reason.includes("US cash open"))).toEqual([]); // a post wake is only valid for an hour
  // already fired: not again
  expect(dueSessions(open - 60 * 60_000, new Set([pre[0]!.key])).filter((d) => d.reason.includes("US cash open") && d.reason.includes("T-90"))).toEqual([]);
});

test("each window has its own pre/post: the MOC window wakes at T-20 and never after; crude and Tokyo name their markets", () => {
  const moc = utc(2026, 12, 3, 20, 50);
  expect(dueSessions(moc - 20 * 60_000, new Set()).map((d) => d.reason).filter((r) => r.includes("MOC"))).toEqual(["session T-20: US MOC imbalance window (all markets) at 2026-12-03T20:50Z"]);
  expect(dueSessions(moc - 21 * 60_000, new Set()).filter((d) => d.reason.includes("MOC"))).toEqual([]);
  expect(dueSessions(moc + 10 * 60_000, new Set()).filter((d) => d.reason.includes("MOC"))).toEqual([]);
  expect(dueSessions(utc(2026, 12, 3, 19, 0), new Set()).map((d) => d.reason)).toContain("session T-90: NYMEX crude settlement (WTI, BRENT) at 2026-12-03T19:30Z");
  expect(dueSessions(utc(2026, 12, 3, 22, 30), new Set()).map((d) => d.reason)).toContain("session T-90: Tokyo open (SP500, NASDAQ) at 2026-12-04T00:00Z");
});

test("the ledger offers a window until its tick completes, then never again (also after a restart), and forgets old ones", () => {
  const f = join(mkdtempSync(join(tmpdir(), "sess-")), "spend.json");
  let now = utc(2026, 12, 3, 13, 0); // 14:30Z - 90m = 13:00Z: the US open's pre wake
  const l = createLedger(f, () => now);
  const first = l.peekDue();
  expect(first.map((d) => d.reason)).toEqual(["session T-90: US cash open (all markets) at 2026-12-03T14:30Z"]);
  expect(l.peekDue()).toEqual([]); // handed out: not offered again at once ...
  now += 6 * 60_000;
  expect(l.peekDue().map((d) => d.reason)).toEqual(first.map((d) => d.reason)); // ... but retried after 5 minutes, because its tick never completed
  l.markDone(first.map((d) => d.key));
  now += 6 * 60_000;
  expect(l.peekDue()).toEqual([]);
  expect(createLedger(f, () => now).peekDue()).toEqual([]); // a restart does not repeat it
  now = utc(2026, 12, 3, 14, 40);
  const post = l.peekDue();
  expect(post.map((d) => d.reason)).toEqual(["session T+10: US cash open (all markets) was due 2026-12-03T14:30Z"]);
  l.markDone(post.map((d) => d.key));
  now = utc(2026, 12, 6, 0, 0);
  l.peekDue();
  expect(Object.keys(l.state.sessionsFired).every((k) => Number(k.split("|")[1]) > utc(2026, 12, 3, 20))).toBe(true);
});

test("a window that expires unhandled is simply gone: a post wake is not offered after T+60m", () => {
  const f = join(mkdtempSync(join(tmpdir(), "sess-")), "spend.json");
  let now = utc(2026, 12, 3, 14, 41);
  const l = createLedger(f, () => now);
  expect(l.peekDue().map((d) => d.reason).some((r) => r.includes("T+10: US cash open"))).toBe(true);
  now = utc(2026, 12, 3, 15, 31); // 61 minutes after
  expect(l.peekDue().map((d) => d.reason).some((r) => r.includes("US cash open"))).toBe(false);
});

test("nextSessions lists the coming windows with their markets for the Agent tab and the TUI", () => {
  const n = nextSessions(utc(2026, 12, 3, 12, 0), 3);
  expect(n.map((x) => [x.at, x.name, x.markets])).toEqual([
    ["2026-12-03T14:30Z", "US cash open", "all markets"], ["2026-12-03T19:30Z", "NYMEX crude settlement", "WTI, BRENT"], ["2026-12-03T20:50Z", "US MOC imbalance window", "all markets"],
  ]);
});
