/** RSS / Atom wire headlines for the news call: fetched with a short cache, never throwing. */

export const DEFAULT_FEEDS: string[] = [
  "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
  "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258",
  "https://feeds.content.dowjones.io/public/rss/mw_topstories",
  "https://hnrss.org/frontpage?points=300",
  "https://news.google.com/rss/search?q=stocks+OR+nasdaq+OR+%22federal+reserve%22+OR+oil+OR+gold+when:6h&hl=en-US&gl=US&ceid=US:en",
  "https://news.google.com/rss/search?q=OPEC+OR+Hormuz+OR+%22oil+supply%22+OR+Iran+oil+OR+Russia+oil+OR+refinery+attack+when:6h&hl=en-US&gl=US&ceid=US:en",
  "https://news.google.com/rss/search?q=%22emergency+meeting%22+OR+%22rate+decision%22+OR+%22trading+halt%22+OR+default+OR+sanctions+when:6h&hl=en-US&gl=US&ceid=US:en",
  "https://news.google.com/rss/search?q=quantum+OR+encryption+OR+cyberattack+OR+outage+OR+sanctions+when:1d&hl=en-US&gl=US&ceid=US:en",
];

/** The feeds to read: NEWS_FEEDS (comma separated URLs) or the defaults. */
export const feedsFromEnv = (v = process.env.NEWS_FEEDS) => v ? v.split(",").map((s) => s.trim()).filter(Boolean) : DEFAULT_FEEDS;

export interface FeedItem { title: string; source: string; at: number; link: string }

const SHOCK = /\b(cyberattack|hacked|outage|halted|trading halt|default|bankrupt|crash|plunges?|emergency|sanctions?|invasion|missile|tariffs?|downgrade|rate (cut|hike)|fed (cuts|hikes)|opec|hormuz|strait|pipeline|refinery|embargo|blockade|ceasefire|airstrike|drone strike)\b/i;
// Quantum, RSA and encryption count only together: a quantum research headline is not a market shock.
const QUANTUM_SHOCK = /\bquantum\b.*\b(encryption|rsa|cryptograph\w*|elliptic|crack\w*|break\w*)\b|\b(encryption|rsa|cryptograph\w*)\b.*\bquantum\b/i;

/** True when a title names a shock to the market: such a title forces a news refresh. */
export const isShock = (title: string) => SHOCK.test(title) || QUANTUM_SHOCK.test(title);

/** Strips CDATA, then decodes entities. &amp; goes first so a double-encoded "&amp;#x2019;" ends as a real apostrophe. */
function clean(raw: string): string {
  const code = (n: number) => (Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => code(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => code(parseInt(d, 10)))
    .replace(/\s+/g, " ").trim();
}

const tag = (block: string, name: string) => block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"))?.[1];

/** RSS <item> (title, pubDate, link) and Atom <entry> (title, updated or published, link href). Items with no title or an unreadable date are dropped. */
export function parseFeed(xml: string, source: string): FeedItem[] {
  const out: FeedItem[] = [];
  for (const [, block] of xml.matchAll(/<(?:item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/(?:item|entry)>/gi)) {
    const title = clean(tag(block!, "title") ?? "");
    const at = Date.parse(clean(tag(block!, "pubDate") ?? tag(block!, "updated") ?? tag(block!, "published") ?? ""));
    const link = clean(tag(block!, "link") ?? "") || block!.match(/<link\b[^>]*\bhref=["']([^"']+)["']/i)?.[1] || "";
    if (title && Number.isFinite(at)) out.push({ title, source, at, link: link.replace(/&amp;/g, "&") });
  }
  return out;
}

const norm = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();

/** Reads every feed in parallel (8 s each). A feed that fails or answers non-2xx is skipped. Titles are deduped (newest kept), newest first. Never throws. */
export async function fetchFeeds(urls: string[], fetchImpl: typeof fetch = fetch): Promise<FeedItem[]> {
  const results = await Promise.allSettled(urls.map(async (url) => {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(8000), headers: { "User-Agent": "Mozilla/5.0 (compatible; desk-agent)" } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return parseFeed(await r.text(), new URL(url).hostname);
  }));
  const best = new Map<string, FeedItem>();
  results.forEach((res, i) => {
    if (res.status === "rejected") { console.error(`feed failed ${urls[i]}: ${(res.reason as Error)?.message ?? res.reason}`); return; }
    for (const it of res.value) {
      const k = norm(it.title), seen = best.get(k);
      if (!seen || it.at > seen.at) best.set(k, it);
    }
  });
  return [...best.values()].sort((a, b) => b.at - a.at);
}

/** "HH:MMZ <source> - <title>" lines for items at or after sinceMs, newest first, at most max. */
export function feedLines(items: FeedItem[], sinceMs: number, max = 25): string {
  return items.filter((i) => i.at >= sinceMs).sort((a, b) => b.at - a.at).slice(0, max)
    .map((i) => `${new Date(i.at).toISOString().slice(11, 16)}Z ${i.source} - ${i.title}`).join("\n");
}

/** The newest item after sinceMs whose title is a shock (see isShock), or null. */
export function shockSince(items: FeedItem[], sinceMs: number): FeedItem | null {
  let best: FeedItem | null = null;
  for (const i of items) if (i.at > sinceMs && isShock(i.title) && (!best || i.at > best.at)) best = i;
  return best;
}

export const WIRE_GAP_MS = 10 * 60_000; // a shock headline starts a news refresh attempt at most this often
export const WIRE_PREFIX = "upkeep: wire: "; // the wake text of a shock: the "upkeep: " prefix makes it a hard trigger that skips no tick

/**
 * The shock headline that should start a news refresh now, or null. It must be newer than both the last digest and the last attempt
 * (a failed attempt counts), and attempts are at least WIRE_GAP_MS apart, so one headline starts at most one attempt.
 */
export function wireShock(items: FeedItem[], s: { digestAt: number | null; lastWireAt: number | null }, now: number): FeedItem | null {
  if (s.lastWireAt !== null && now - s.lastWireAt < WIRE_GAP_MS) return null;
  return shockSince(items, Math.max(s.digestAt ?? 0, s.lastWireAt ?? 0));
}

/** The journal line for a digest. The word BIAS is replaced, so parseBias can never read a headline as the agent's own bias. */
export const newsJournalLine = (reason: string, digest: string) =>
  `NEWS (${reason}): ${digest.split("\n").join(" | ")}`.replace(/\bBIAS\b/gi, "tilt");

/** Refetches only when the cached result is older than ttlMs. An empty result counts as fetched. */
export function createFeedCache(fetchAll: () => Promise<FeedItem[]>, ttlMs = 5 * 60_000) {
  let cached: { at: number; items: FeedItem[] } | null = null;
  return async (now: number): Promise<FeedItem[]> => {
    if (!cached || now - cached.at >= ttlMs) cached = { at: now, items: await fetchAll() };
    return cached.items;
  };
}
