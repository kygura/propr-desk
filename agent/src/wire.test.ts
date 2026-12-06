import { expect, test } from "bun:test";
import { createWireBook, parseTriage, sameStory, storyWords, triageList, WIRE_BLOCK_MAX, WIRE_REVIEW_MS, WIRE_SEED_MS } from "./wire";
import type { FeedItem } from "./rss";

const MIN = 60_000, T0 = Date.UTC(2026, 11, 6, 12, 0);
const item = (title: string, at: number, source = "news.google.com"): FeedItem => ({ title, source, at, link: "" });

test("the first read only seeds: old headlines count as known, recent ones go to triage and stay unread", () => {
  const w = createWireBook();
  const fresh = w.ingest([item("Old story", T0 - WIRE_SEED_MS - MIN), item("New story", T0 - 5 * MIN)], T0);
  expect(fresh.map((i) => i.title)).toEqual(["New story"]);
  expect(w.unread().map((i) => i.title)).toEqual(["New story"]);
  expect(w.ingest([item("Old story", T0 - WIRE_SEED_MS - MIN), item("New story", T0 - 5 * MIN)], T0 + MIN)).toEqual([]); // nothing is triaged twice
});

test("every unread headline reaches the senior's block, flagged ones marked, until the senior reads them", () => {
  const w = createWireBook();
  w.ingest([], T0);
  const fresh = w.ingest([item("Refinery strike in Texas", T0 + MIN), item("Chip export ban widened", T0 + 2 * MIN), item("Local bakery opens", T0 + 3 * MIN)], T0 + 3 * MIN);
  w.flag(fresh.find((i) => i.title.startsWith("Chip"))!, "megacap tech -> Nasdaq 100", T0 + 3 * MIN);
  const b = w.block();
  expect(b).toContain("3 headlines, all of them");
  expect(b).toContain("Local bakery opens"); // unflagged headlines are listed too: nothing is filtered out of the senior's view
  expect(b).toContain("Chip export ban widened  [FLAGGED: megacap tech -> Nasdaq 100]");
  expect(b.indexOf("Local bakery")).toBeLessThan(b.indexOf("Refinery")); // newest first
  w.read(T0 + 4 * MIN);
  expect(w.unread()).toEqual([]);
  expect(w.block()).toBe("Wire since your last run: no new headlines.");
});

test("a long backlog is listed up to the cap and the rest counted", () => {
  const w = createWireBook();
  w.ingest([], T0);
  w.ingest(Array.from({ length: WIRE_BLOCK_MAX + 5 }, (_, k) => item(`Headline number ${k}`, T0 + k * 1000)), T0 + MIN);
  expect(w.block()).toContain(`(+5 older unread headlines not listed)`);
});

test("one story wakes the senior once, whatever the source or wording", () => {
  const w = createWireBook();
  w.ingest([], T0);
  const [a] = w.ingest([item("Saudi refinery hit by drone strike - Reuters", T0 + MIN)], T0 + MIN);
  expect(w.repeat(a!)).toBe(false);
  w.flag(a!, "supply shock -> Brent", T0 + MIN);
  expect(w.repeat(item("Drone strike hits Saudi refinery - CNBC", T0 + 5 * MIN))).toBe(true);
  expect(w.repeat(item("Fed holds rates steady", T0 + 5 * MIN))).toBe(false);
  expect(w.recentWoke(T0 + 5 * MIN)).toEqual(["Saudi refinery hit by drone strike - Reuters"]);
});

test("story words drop the publisher suffix and stop words; similarity needs a real overlap", () => {
  expect([...storyWords("OPEC+ agrees surprise cut - Bloomberg")]).toEqual(["opec+", "agrees", "surprise", "cut"]);
  expect(sameStory(storyWords("OPEC+ agrees surprise output cut"), storyWords("OPEC+ agrees a surprise cut in output"))).toBe(true);
  expect(sameStory(storyWords("OPEC+ agrees surprise output cut"), storyWords("OPEC+ meeting delayed"))).toBe(false);
  expect(sameStory(new Set(), storyWords("anything"))).toBe(false);
});

test("a headline unread for the review window forces a senior review, and reading clears it", () => {
  const w = createWireBook();
  w.ingest([], T0);
  w.ingest([item("Quiet headline", T0 + MIN)], T0 + MIN);
  expect(w.reviewDue(T0 + MIN + WIRE_REVIEW_MS - 1)).toBe(0);
  expect(w.reviewDue(T0 + MIN + WIRE_REVIEW_MS)).toBe(1);
  w.read(T0 + MIN + WIRE_REVIEW_MS);
  expect(w.reviewDue(T0 + MIN + 2 * WIRE_REVIEW_MS)).toBe(0);
});

test("parseTriage reads the JSON, drops numbers out of range or repeated, and reads junk as nothing flagged", () => {
  expect(parseTriage('ok {"wake":[{"n":2,"why":"ban -> Nasdaq"},{"n":9,"why":"x"},{"n":2,"why":"dup"},{"n":1}]}', 3)).toEqual([{ n: 2, why: "ban -> Nasdaq" }, { n: 1, why: "flagged" }]);
  expect(parseTriage('{"wake":[]}', 3)).toEqual([]);
  expect(parseTriage("no json", 3)).toEqual([]);
  expect(parseTriage("{broken", 3)).toEqual([]);
});

test("the triage list is numbered from 1, with time and source", () => {
  const w = createWireBook();
  w.ingest([], T0);
  const fresh = w.ingest([item("B", T0 + 2 * MIN, "cnbc.com"), item("A", T0 + MIN)], T0 + 2 * MIN);
  expect(triageList(fresh)).toBe("1. 12:02Z cnbc.com - B\n2. 12:01Z news.google.com - A");
});
