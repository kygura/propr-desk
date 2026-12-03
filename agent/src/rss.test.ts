import { expect, test } from "bun:test";
import { createFeedCache, DEFAULT_FEEDS, feedLines, feedsFromEnv, fetchFeeds, newsJournalLine, parseFeed, isShock, shockSince, WIRE_GAP_MS, wireShock, type FeedItem } from "./rss";

const RSS = `<?xml version="1.0"?><rss><channel><title>Feed</title>
<item><title><![CDATA[Fed holds rates; Powell&amp;#x2019;s tone is firm]]></title><link>https://x.test/a?i=1&amp;j=2</link><pubDate>Wed, 02 Dec 2026 14:05:00 GMT</pubDate></item>
<item><title>Oil &amp; gas &lt;up&gt; &quot;again&quot; &#39;now&#39; &#x41;&#66;</title><link>https://x.test/b</link><pubDate>Wed, 02 Dec 2026 13:00:00 GMT</pubDate></item>
<item><title></title><pubDate>Wed, 02 Dec 2026 12:00:00 GMT</pubDate></item>
<item><title>No date here</title><pubDate>not a date</pubDate></item>
</channel></rss>`;

const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title>
<entry><title type="html">Cloudflare CEO warns on RSA</title><link rel="alternate" href="https://y.test/1"/><updated>2026-12-02T15:30:00Z</updated></entry>
<entry><title>Only published</title><link href="https://y.test/2"/><published>2026-12-02T10:00:00Z</published></entry>
</feed>`;

const item = (title: string, at: number, source = "s.test"): FeedItem => ({ title, source, at, link: "" });
const T0 = Date.UTC(2026, 11, 2, 12, 0);
const MIN = 60_000;

test("an RSS sample is parsed: CDATA stripped, entities decoded (double-encoded ones too), bad items dropped", () => {
  const items = parseFeed(RSS, "x.test");
  expect(items.map((i) => i.title)).toEqual([
    "Fed holds rates; Powell’s tone is firm",
    `Oil & gas <up> "again" 'now' AB`,
  ]);
  expect(items[0]).toMatchObject({ source: "x.test", at: Date.UTC(2026, 11, 2, 14, 5), link: "https://x.test/a?i=1&j=2" });
});

test("an Atom sample is parsed: updated or published, link href", () => {
  expect(parseFeed(ATOM, "y.test")).toEqual([
    { title: "Cloudflare CEO warns on RSA", source: "y.test", at: Date.UTC(2026, 11, 2, 15, 30), link: "https://y.test/1" },
    { title: "Only published", source: "y.test", at: Date.UTC(2026, 11, 2, 10, 0), link: "https://y.test/2" },
  ]);
});

test("fetchFeeds skips a rejecting feed and a 500, dedupes overlapping titles keeping the newest, sorts newest first", async () => {
  const rss = (items: [string, string][]) => `<rss><channel>${items.map(([t, d]) => `<item><title>${t}</title><pubDate>${d}</pubDate></item>`).join("")}</channel></rss>`;
  const bodies: Record<string, Response | Error> = {
    "https://a.test/feed": new Response(rss([["Gold  hits record", "Wed, 02 Dec 2026 10:00:00 GMT"], ["Only in A", "Wed, 02 Dec 2026 09:00:00 GMT"]])),
    "https://b.test/feed": new Response(rss([["gold hits RECORD", "Wed, 02 Dec 2026 11:00:00 GMT"]])),
    "https://c.test/feed": new Response("down", { status: 500 }),
    "https://d.test/feed": new Error("boom"),
  };
  const seen: RequestInit[] = [];
  const fake = (async (url: string, init?: RequestInit) => {
    seen.push(init!);
    const r = bodies[url]!;
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  const items = await fetchFeeds(Object.keys(bodies), fake);
  expect(items.map((i) => [i.source, i.title])).toEqual([["b.test", "gold hits RECORD"], ["a.test", "Only in A"]]);
  expect((seen[0]!.headers as Record<string, string>)["User-Agent"]).toBe("Mozilla/5.0 (compatible; desk-agent)");
  expect(seen[0]!.signal).toBeDefined();
});

test("fetchFeeds never throws, even when every feed fails", async () => {
  const fake = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
  expect(await fetchFeeds(["https://a.test/x", "not a url"], fake)).toEqual([]);
});

test("feedLines keeps the window, newest first, capped, as HH:MMZ source - title", () => {
  const items = [item("old", T0 - 7 * 60 * MIN), item("a", T0 + 5 * MIN, "cnbc.com"), item("b", T0 + 30 * MIN, "hnrss.org"), item("c", T0)];
  expect(feedLines(items, T0)).toBe("12:30Z hnrss.org - b\n12:05Z cnbc.com - a\n12:00Z s.test - c");
  expect(feedLines(items, T0, 2)).toBe("12:30Z hnrss.org - b\n12:05Z cnbc.com - a");
  expect(feedLines(items, T0 + 99 * MIN)).toBe("");
});

test("shockSince picks only newer items that match, newest of them", () => {
  const items = [
    item("Quiet day on Wall Street", T0 + 50 * MIN),
    item("Cloudflare CEO warns quantum could break RSA", T0 + 20 * MIN),
    item("Exchange outage halts trading", T0 + 40 * MIN),
    item("Tariffs announced", T0 - 10 * MIN),
  ];
  expect(shockSince(items, T0)?.title).toBe("Exchange outage halts trading");
  expect(shockSince(items, T0 + 40 * MIN)).toBeNull(); // not strictly newer
  expect(shockSince([item("Rates steady", T0 + MIN)], 0)).toBeNull();
  expect(shockSince([], 0)).toBeNull();
});

test("isShock: quantum counts only near encryption or cracking, oil and geopolitics terms count", () => {
  expect(isShock("Google Quantum AI Hardware Hosts A Repeating, Stable Time Crystal")).toBe(false);
  expect(isShock("Cloudflare CEO warns quantum could break RSA")).toBe(true);
  expect(isShock("Quantum computers threaten elliptic curve cryptography")).toBe(true);
  expect(isShock("RSA encryption is safe for now")).toBe(false); // no quantum, no shock word
  expect(isShock("Drone strike hits Saudi refinery")).toBe(true);
  for (const t of ["OPEC+ agrees surprise cut", "Tanker traffic halts in Hormuz", "Pipeline blast", "EU weighs oil embargo", "Port blockade begins", "Ceasefire collapses", "Airstrike near the Strait"]) expect(isShock(t)).toBe(true);
  expect(isShock("Apple releases new iPhone")).toBe(false);
});

test("the default feeds include the oil geopolitics and macro shock searches", () => {
  expect(DEFAULT_FEEDS.some((u) => u.includes("q=OPEC+OR+Hormuz+OR+%22oil+supply%22+OR+Iran+oil+OR+Russia+oil+OR+refinery+attack+when:6h"))).toBe(true);
  expect(DEFAULT_FEEDS.some((u) => u.includes("q=%22emergency+meeting%22+OR+%22rate+decision%22+OR+%22trading+halt%22+OR+default+OR+sanctions+when:6h"))).toBe(true);
});

test("the feed cache refetches only after its ttl, and an empty result still counts", async () => {
  let calls = 0;
  const cache = createFeedCache(async () => { calls++; return []; }, 5 * MIN);
  await cache(T0);
  await cache(T0 + 4 * MIN);
  expect(calls).toBe(1);
  await cache(T0 + 5 * MIN);
  expect(calls).toBe(2);
});

test("NEWS_FEEDS overrides the defaults", () => {
  expect(feedsFromEnv("")).toBe(DEFAULT_FEEDS);
  expect(feedsFromEnv(" https://a.test/x , ,https://b.test/y")).toEqual(["https://a.test/x", "https://b.test/y"]);
});

test("wireShock needs a headline newer than the last digest and the last attempt, and attempts 10 minutes apart", () => {
  const shock = item("Cloudflare CEO warns quantum could break RSA", T0 + 30 * MIN);
  const items = [item("Quiet day", T0 + 40 * MIN), shock];
  expect(wireShock(items, { digestAt: null, lastWireAt: null }, T0 + 31 * MIN)).toBe(shock);
  expect(wireShock(items, { digestAt: T0 + 30 * MIN, lastWireAt: null }, T0 + 31 * MIN)).toBeNull(); // the digest already saw it
  expect(wireShock(items, { digestAt: T0, lastWireAt: T0 + 31 * MIN }, T0 + 31 * MIN + WIRE_GAP_MS - 1)).toBeNull(); // too soon after an attempt
  expect(wireShock(items, { digestAt: T0, lastWireAt: T0 + 31 * MIN }, T0 + 31 * MIN + WIRE_GAP_MS)).toBeNull(); // attempted after the headline: one headline, one attempt
  const later = [...items, item("Exchange outage halts trading", T0 + 50 * MIN)];
  expect(wireShock(later, { digestAt: T0, lastWireAt: T0 + 31 * MIN }, T0 + 51 * MIN)?.title).toBe("Exchange outage halts trading");
  expect(wireShock([], { digestAt: null, lastWireAt: null }, T0)).toBeNull();
});

test("the NEWS journal line is one line and never holds the word BIAS", () => {
  const line = newsJournalLine("wire: BIAS flips", "a\nBias long on gold\nbiased view stays\nNARRATIVE: gold - tilt - steady");
  expect(line).toBe("NEWS (wire: tilt flips): a | tilt long on gold | biased view stays | NARRATIVE: gold - tilt - steady");
  expect(line).not.toMatch(/\bBIAS\b/i);
});
