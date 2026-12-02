import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLedger } from "./budget";
import { blackoutEvent, dueEvents, eventForAsset, eventLine, EVENT_WAKES_PER_DAY, MAX_EVENTS, mergeEvents, NAME_MAX, parseEvents, type EventRec } from "./events";
import { assembleDigest, withoutEvents } from "./narrative";
import { decide } from "./decide";
import { createSoftGate } from "./soft";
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

test("events are deduped by normalized name within 30 minutes (the latest time wins), keep their flags, and drop the old and the far", () => {
  const known: EventRec[] = [{ t: NFP, name: "NFP", markets: "indices", pre: true, post: false }];
  const merged = mergeEvents(known, parseEvents(digest), NOW);
  expect(merged.map((e) => e.name)).toEqual(["EIA crude inventories", "NFP"]); // "nfp" at the same time is the same event; sorted by time
  expect(merged[1]).toMatchObject({ pre: true, post: false, markets: "indices, gold" }); // the flags of the known one survive the re-listing
  expect(mergeEvents([], [{ t: NOW + H, name: "soon", markets: "x" }], NOW).map((e) => e.name)).toEqual(["soon"]);
  expect(mergeEvents([], [{ t: NOW + 80 * H, name: "far", markets: "x" }], NOW)).toEqual([]);
  expect(mergeEvents([], [{ t: NOW - 2 * H - MIN, name: "over", markets: "x" }, { t: NOW - 119 * MIN, name: "just over", markets: "x" }], NOW).map((e) => e.name)).toEqual(["just over"]); // kept until T+2h
});

test("the same event listed with other punctuation or a time 30 minutes off is one event, with the latest time; a bigger gap is another event", () => {
  const known: EventRec[] = [{ t: NFP, name: "Non-Farm Payrolls (NFP)", markets: "indices", pre: true, post: true }];
  const moved = mergeEvents(known, [{ t: NFP + 30 * MIN, name: "non farm payrolls NFP", markets: "indices, gold" }], NOW);
  expect(moved).toEqual([{ t: NFP + 30 * MIN, name: "non farm payrolls NFP", markets: "indices, gold", pre: false, post: false }]); // a changed time starts its wakes over
  expect(mergeEvents(known, [{ t: NFP + 31 * MIN, name: "Non-Farm Payrolls (NFP)", markets: "x" }], NOW)).toHaveLength(2);
});

test("names are cut to 80 characters and at most 12 events are kept (the nearest)", () => {
  expect(parseEvents(`EVENT: 2026-12-04T13:30Z - ${"x".repeat(200)} - oil`)[0]!.name).toHaveLength(NAME_MAX);
  const many = Array.from({ length: 20 }, (_, i) => ({ t: NOW + (i + 1) * H, name: `event ${i}`, markets: "oil" }));
  const kept = mergeEvents([], many, NOW);
  expect(kept).toHaveLength(MAX_EVENTS);
  expect(kept[0]!.name).toBe("event 0");
  expect(kept.at(-1)!.name).toBe("event 11");
});

test("an event level needs an event of the asset's group (or all markets) from the last 2h to the next 72h", () => {
  const e = (over: Partial<EventRec>): EventRec => ({ t: NOW + H, name: "x", markets: "indices, gold", pre: false, post: false, ...over });
  expect(eventForAsset([e({})], "xyz:SP500", NOW)).not.toBeNull();
  expect(eventForAsset([e({})], "xyz:XYZ100", NOW)).not.toBeNull();
  expect(eventForAsset([e({})], "xyz:GOLD", NOW)).not.toBeNull();
  expect(eventForAsset([e({})], "xyz:CL", NOW)).toBeNull();
  expect(eventForAsset([e({ markets: "oil" })], "xyz:BRENTOIL", NOW)).not.toBeNull();
  expect(eventForAsset([e({ markets: "all markets" })], "xyz:CL", NOW)).not.toBeNull();
  expect(eventForAsset([e({ t: NOW - 2 * H })], "xyz:SP500", NOW)).not.toBeNull();
  expect(eventForAsset([e({ t: NOW - 2 * H - MIN })], "xyz:SP500", NOW)).toBeNull();
  expect(eventForAsset([e({ t: NOW + 72 * H })], "xyz:SP500", NOW)).not.toBeNull();
  expect(eventForAsset([e({ t: NOW + 72 * H + MIN })], "xyz:SP500", NOW)).toBeNull();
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

test("the ledger offers T-90 / T+10 until their tick completes; a handled one is gone for good (also after a restart); upcoming shows the next", () => {
  const f = join(mkdtempSync(join(tmpdir(), "ev-")), "spend.json");
  let now = NFP - 2 * H;
  const l = createLedger(f, () => now);
  l.addEvents(parseEvents("EVENT: 2026-12-04T13:30Z - NFP - indices, gold"));
  l.addEvents(parseEvents("EVENT: 2026-12-04T13:30Z - NFP - indices, gold")); // listed again: no duplicate
  expect(l.upcoming()).toHaveLength(1);
  expect(l.peekDue()).toEqual([]);
  now = NFP - 89 * MIN;
  const pre = l.peekDue().filter((d) => d.key.startsWith("event|")); // (the race review is on its own clock)
  expect(pre.map((d) => d.reason)).toEqual(["event T-90: NFP (indices, gold) at 2026-12-04T13:30Z"]);
  expect(l.peekDue().filter((d) => d.key.startsWith("event|"))).toEqual([]); // handed out: not offered again at once
  now += 6 * MIN;
  expect(l.peekDue().filter((d) => d.key.startsWith("event|")).map((d) => d.reason)).toEqual(pre.map((d) => d.reason)); // its tick was dropped (cap, budget, error): retried after 5 minutes
  l.markDone(pre.map((d) => d.key));
  now += 6 * MIN;
  expect(l.peekDue().filter((d) => d.key.startsWith("event|"))).toEqual([]);
  expect(createLedger(f, () => now).peekDue().filter((d) => d.key.startsWith("event|"))).toEqual([]); // and after a restart
  now = NFP - 20 * MIN;
  expect(l.blackout()?.name).toBe("NFP");
  now = NFP + 12 * MIN;
  const post = l.peekDue().filter((d) => d.key.startsWith("event|")); // (the session windows are on their own clock)
  expect(post.map((d) => d.reason)).toEqual(["event T+10: NFP (indices, gold) was due 2026-12-04T13:30Z"]);
  l.markDone(post.map((d) => d.key));
  expect(eventLine(l.upcoming()[0]!, NFP - 30 * MIN)).toBe("2026-12-04T13:30Z NFP (indices, gold) in 30m");
});

test("an event wake that never completes expires: nothing is offered after T (pre) or T+60m (post)", () => {
  const l = createLedger(null, () => NFP + 61 * MIN);
  l.addEvents([{ t: NFP, name: "NFP", markets: "indices" }]);
  expect(l.peekDue()).toEqual([]);
});

test("at most 6 event-driven hard wakes per UTC day", () => {
  let now = NFP - 80 * MIN;
  const l = createLedger(null, () => now);
  l.addEvents(Array.from({ length: 8 }, (_, i) => ({ t: NFP + i * 5 * MIN + 5 * H, name: `event ${i}`, markets: "oil" })));
  now = NFP + 5 * H - 85 * MIN;
  const first = l.peekDue();
  expect(first.length).toBeGreaterThan(0);
  l.markDone(first.map((d) => d.key));
  for (const d of first) expect(d.key).toContain("event|");
  // burn the rest of the day's allowance
  let handled = first.length;
  for (let guard = 0; handled < EVENT_WAKES_PER_DAY && guard < 50; guard++) { now += 6 * MIN; const due = l.peekDue(); l.markDone(due.map((d) => d.key)); handled += due.length; }
  expect(l.state.eventWakesToday).toBeGreaterThanOrEqual(EVENT_WAKES_PER_DAY);
  now += 3 * MIN;
  expect(l.peekDue().filter((d) => d.key.startsWith("event|"))).toEqual([]);
});

test("a due event or session moment is a HARD trigger (kind event / session) that the hourly cap does not stop, and the budget modes still apply", () => {
  const base = { mode: "ok" as const, stale: [], lastEscalationAt: NOW, now: NOW, maxQuietHours: 6, nearPct: 0.15 };
  const e = "event T-90: NFP (indices, gold) at 2026-12-04T13:30Z";
  const s = "session T-90: US cash open (all markets) at 2026-12-03T14:30Z";
  expect(triggers({ ...base, wake: e })).toMatchObject([{ tier: "hard", kind: "event", reason: e }]);
  expect(triggers({ ...base, wake: s })).toMatchObject([{ tier: "hard", kind: "session", reason: s }]);
  expect(triggers({ ...base, wake: `${e} | ${s}` }).map((t) => t.kind)).toEqual(["event", "session"]); // joined moments
  expect(triggers({ ...base, wake: "session T+10: x (all markets) was due y" })[0]?.tier).toBe("hard");
  expect(triggers({ ...base, wake: "scheduled" })).toEqual([]);
  expect(triggers({ ...base, mode: "restricted", wake: e })).toEqual([]); // from 80% only fills
  expect(triggers({ ...base, mode: "exhausted", wake: e })).toEqual([]);
  const full = Array.from({ length: 4 }, (_, i) => NOW - i * MIN); // the hourly cap (4) is reached
  const call = (wake: string) => decide({ triggers: triggers({ ...base, wake }), mode: "ok", escalationTimes: full, now: NOW, maxPerHour: 4, gate: createSoftGate().evaluate([], NOW, { softPersist: 3, softCooldownMin: 120 }) });
  expect(call(e).tier).toBe("senior");
  expect(call(s).tier).toBe("senior"); // sessions and manual ticks are exempt too
  expect(call("manual").tier).toBe("senior");
  expect(call("position opened: xyz:SP500 long - -> 1").tier).toBe("senior");
  expect(call("position changed: xyz:SP500 long 1 -> 2")).toMatchObject({ tier: null, dropped: "cap" });
  expect(call("SP500 +1.2% in 5m")).toMatchObject({ tier: null, dropped: "cap" });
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
