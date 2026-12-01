import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLedger } from "./budget";
import { blackoutEvent, dueEvents, eventLine, mergeEvents, parseEvents, type EventRec } from "./events";
import { assembleDigest, withoutEvents } from "./narrative";
import { exemptFromCap } from "./soft";
import { triggers } from "./screen";

const MIN = 60_000, H = 3_600_000;
const NOW = Date.UTC(2026, 11, 3, 6, 0);
const NFP = Date.UTC(2026, 11, 4, 13, 30);
const digest = [
  "NARRATIVE: indices - rate-cut hopes - steady",
  "EVENT: 2026-12-04T13:30Z - NFP - indices, gold",
  "EVENT: 2026-12-03T15:30 - EIA crude inventories - oil",
  "EVENT: 2026-12-04T13:30:00Z - nfp - indices, gold",
  "EVENT: tomorrow morning - Fed speaker - indices",
  "09:00 FOMC minutes - hawkish - indices down",
].join("\n");

test("EVENT lines parse: ISO time (Z and seconds optional), name, markets; garbage is skipped", () => {
  const p = parseEvents(digest);
  expect(p.map((e) => [new Date(e.t).toISOString(), e.name, e.markets])).toEqual([
    ["2026-12-04T13:30:00.000Z", "NFP", "indices, gold"], ["2026-12-03T15:30:00.000Z", "EIA crude inventories", "oil"], ["2026-12-04T13:30:00.000Z", "nfp", "indices, gold"],
  ]);
  expect(parseEvents("")).toEqual([]);
});

test("events are deduped by name and time (case and spacing aside), keep their flags, and drop the past and the far future", () => {
  const known: EventRec[] = [{ t: NFP, name: "NFP", markets: "indices", pre: true, post: false }];
  const merged = mergeEvents(known, parseEvents(digest), NOW);
  expect(merged.map((e) => e.name)).toEqual(["EIA crude inventories", "NFP"]); // sorted by time
  expect(merged[1]).toMatchObject({ pre: true, post: false }); // the flags of the known one survive the re-listing
  expect(mergeEvents([], [{ t: NOW - 2 * H, name: "old", markets: "x" }, { t: NOW + 80 * H, name: "far", markets: "x" }, { t: NOW + H, name: "soon", markets: "x" }], NOW).map((e) => e.name)).toEqual(["soon"]);
});

const ev: EventRec = { t: NFP, name: "NFP", markets: "indices, gold", pre: false, post: false };

test("T-90 and T+10 are due once each, in their own time", () => {
  expect(dueEvents([ev], NFP - 91 * MIN)).toEqual([]);
  const pre = dueEvents([ev], NFP - 90 * MIN);
  expect(pre.map((d) => [d.phase, d.reason])).toEqual([["pre", "event T-90: NFP (indices, gold) at 2026-12-04T13:30Z"]]);
  expect(dueEvents([{ ...ev, pre: true }], NFP - 60 * MIN)).toEqual([]); // used
  expect(dueEvents([ev], NFP + 9 * MIN).filter((d) => d.phase === "post")).toEqual([]);
  expect(dueEvents([{ ...ev, pre: true }], NFP + 10 * MIN).map((d) => d.reason)).toEqual(["event T+10: NFP (indices, gold) was due 2026-12-04T13:30Z"]);
  expect(dueEvents([{ ...ev, pre: true }], NFP + 61 * MIN)).toEqual([]); // too late to react
});

test("blackout: no new entries from T-30 to T+15", () => {
  expect(blackoutEvent([ev], NFP - 31 * MIN)).toBeNull();
  expect(blackoutEvent([ev], NFP - 30 * MIN)?.name).toBe("NFP");
  expect(blackoutEvent([ev], NFP)?.name).toBe("NFP");
  expect(blackoutEvent([ev], NFP + 15 * MIN)?.name).toBe("NFP");
  expect(blackoutEvent([ev], NFP + 16 * MIN)).toBeNull();
});

test("the ledger keeps events, fires each T-90 / T+10 once, survives a restart and shows the upcoming ones", () => {
  const f = join(mkdtempSync(join(tmpdir(), "ev-")), "spend.json");
  let now = NFP - 2 * H;
  const l = createLedger(f, () => now);
  l.addEvents(parseEvents("EVENT: 2026-12-04T13:30Z - NFP - indices, gold"));
  l.addEvents(parseEvents("EVENT: 2026-12-04T13:30Z - NFP - indices, gold")); // listed again: no duplicate
  expect(l.upcoming()).toHaveLength(1);
  expect(l.consumeDue()).toEqual([]);
  now = NFP - 89 * MIN;
  expect(l.consumeDue().map((d) => d.phase)).toEqual(["pre"]);
  expect(l.consumeDue()).toEqual([]); // once
  expect(createLedger(f, () => now).consumeDue()).toEqual([]); // and after a restart
  now = NFP - 20 * MIN;
  expect(l.blackout()?.name).toBe("NFP");
  now = NFP + 12 * MIN;
  expect(l.consumeDue().map((d) => d.phase)).toEqual(["post"]);
  expect(eventLine(l.upcoming()[0]!, NFP - 30 * MIN)).toBe("2026-12-04T13:30Z NFP (indices, gold) in 30m");
});

test("a due event or session moment is a HARD trigger, outside the hourly cap only for events", () => {
  const base = { mode: "ok" as const, stale: [], lastEscalationAt: NOW, now: NOW, maxQuietHours: 6, nearPct: 0.15 };
  const e = "event T-90: NFP (indices, gold) at 2026-12-04T13:30Z";
  const s = "session T-90: US cash open (all markets) at 2026-12-03T14:30Z";
  expect(triggers({ ...base, wake: e })).toMatchObject([{ tier: "hard", reason: e }]);
  expect(triggers({ ...base, wake: s })).toMatchObject([{ tier: "hard", reason: s }]);
  expect(triggers({ ...base, wake: "session T+10: x (all markets) was due y" })[0]?.tier).toBe("hard");
  expect(triggers({ ...base, wake: "scheduled" })).toEqual([]);
  expect(exemptFromCap(e)).toBe(true);
  expect(exemptFromCap(s)).toBe(false);
  expect(triggers({ ...base, mode: "restricted", wake: e })).toEqual([]); // from 80% only fills
  expect(triggers({ ...base, mode: "exhausted", wake: e })).toEqual([]);
});

test("the stored digest keeps EVENT lines (after the narrative), and the snapshot shows the digest without them", () => {
  const d = assembleDigest(digest);
  const lines = d.split("\n");
  expect(lines[0]).toStartWith("NARRATIVE:");
  expect(lines.filter((l) => l.startsWith("EVENT:"))).toHaveLength(4);
  expect(lines.indexOf(lines.find((l) => l.startsWith("EVENT:"))!)).toBe(1);
  expect(withoutEvents(d)).not.toContain("EVENT:");
  expect(withoutEvents(d)).toContain("FOMC minutes");
  const many = assembleDigest(Array.from({ length: 12 }, (_, i) => `EVENT: 2026-12-04T1${i % 10}:00Z - E${i} - oil`).join("\n"));
  expect(many.split("\n")).toHaveLength(6);
});
