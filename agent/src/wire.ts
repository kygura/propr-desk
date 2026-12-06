import type { FeedItem } from "./rss.js";

/**
 * The wire, as the senior sees it. Every headline the feeds bring is kept here until the senior (Opus) has read it: no regex and no cheap model
 * decides what it never sees. A separate triage agent (the manager model) only decides which new headlines are worth waking the senior for NOW;
 * the rest wait for the senior's next run, which reads all of them. When nothing wakes the senior for WIRE_REVIEW_MS, a review run is forced, so a
 * headline never sits unread longer than that.
 */
export interface WireItem extends FeedItem { seenAt: number; flag?: string }

export const WIRE_KEEP_MS = 12 * 3_600_000; // headlines (and stories that woke the senior) are forgotten after this
export const WIRE_REVIEW_MS = 120 * 60_000; // the oldest unread headline forces a senior review after this long
export const WIRE_SEED_MS = 30 * 60_000; // on the first read, headlines older than this are taken as already known (a restart is not news)
export const WIRE_BLOCK_MAX = 60; // headlines listed in the senior's header; any older unread ones are counted
export const TRIAGE_MAX = 40; // headlines per triage call, newest first
export const STORY_SIM = 0.5; // two titles with this much word overlap (Jaccard) are one story

const STOP = new Set("the a an and or of to in on for at by with from as is are was were be been it its this that after over into amid says said say new will would could may might has have had not but than more most up down out about against under".split(" "));
const norm = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();
/** The words that make a story: lower case, publisher suffix (" - Reuters") dropped, short words and stop words out. */
export function storyWords(title: string): Set<string> {
  const body = title.replace(/\s+[-|–—]\s+[^-|–—]{2,40}$/, "");
  return new Set(body.toLowerCase().replace(/[^a-z0-9$%.+ ]/g, " ").split(/\s+/).map((w) => w.replace(/^\.+|\.+$/g, "")).filter((w) => w.length >= 3 && !STOP.has(w)));
}
export function sameStory(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || !b.size) return false;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both) >= STORY_SIM;
}

const hhmm = (t: number) => new Date(t).toISOString().slice(11, 16) + "Z";

export function createWireBook() {
  const items = new Map<string, WireItem>(); // normalized title -> item
  const woke: { words: Set<string>; at: number }[] = []; // stories that already woke the senior
  let seeded = false, readAt = 0;
  const prune = (now: number) => {
    for (const [k, i] of items) if (now - i.seenAt > WIRE_KEEP_MS && i.seenAt <= readAt) items.delete(k);
    while (woke.length && now - woke[0]!.at > WIRE_KEEP_MS) woke.shift();
  };
  const unread = () => [...items.values()].filter((i) => i.seenAt > readAt).sort((a, b) => b.at - a.at);
  return {
    /** Takes in a feed read; returns the headlines never seen before, newest first (the triage agent's input). The first read only seeds. */
    ingest(feed: FeedItem[], now: number): WireItem[] {
      prune(now);
      const fresh: WireItem[] = [];
      for (const f of feed) {
        const k = norm(f.title);
        if (items.has(k)) continue;
        const old = !seeded && f.at < now - WIRE_SEED_MS;
        const it: WireItem = { ...f, seenAt: old ? now - 1 : now };
        items.set(k, it);
        if (!old) fresh.push(it);
      }
      if (!seeded) { seeded = true; readAt = Math.max(readAt, now - 1); } // the seeded ones count as read
      return fresh.sort((a, b) => b.at - a.at);
    },
    /** True when this headline's story already woke the senior (within WIRE_KEEP_MS): one story wakes it once, whatever the source or wording. */
    repeat(it: Pick<FeedItem, "title">): boolean { const w = storyWords(it.title); return woke.some((s) => sameStory(s.words, w)); },
    /** The triage agent flagged it and it wakes the senior now. */
    flag(it: WireItem, why: string, now: number): void { it.flag = why; woke.push({ words: storyWords(it.title), at: now }); },
    /** Titles of the stories that woke the senior lately, for the triage agent (so it does not flag them again). */
    recentWoke(now: number, max = 12): string[] {
      return [...items.values()].filter((i) => i.flag && now - i.seenAt <= WIRE_KEEP_MS).sort((a, b) => b.seenAt - a.seenAt).slice(0, max).map((i) => i.title);
    },
    unread,
    /** The senior read everything taken in up to `at`. */
    read(at: number): void { readAt = Math.max(readAt, at); },
    /** Some headline has waited WIRE_REVIEW_MS for the senior: a review run is due. */
    reviewDue(now: number): number { const u = unread(); return u.length && now - Math.min(...u.map((i) => i.seenAt)) >= WIRE_REVIEW_MS ? u.length : 0; },
    /** The header block: every unread headline, newest first, flagged ones marked with the triage agent's reason. */
    block(): string {
      const u = unread();
      if (!u.length) return "Wire since your last run: no new headlines.";
      const lines = u.slice(0, WIRE_BLOCK_MAX).map((i) => `${hhmm(i.at)} ${i.source} - ${i.title}${i.flag ? `  [FLAGGED: ${i.flag}]` : ""}`);
      const more = u.length - lines.length;
      return `Wire since your last run (${u.length} headlines, all of them, newest first; FLAGGED = the triage agent thinks it needs you now). ` +
        `Read every line for second-order effects on the book and the thesis, not only the flagged ones:\n${lines.join("\n")}${more > 0 ? `\n(+${more} older unread headlines not listed)` : ""}`;
    },
  };
}
export type WireBook = ReturnType<typeof createWireBook>;

/** The triage agent's answer: {"wake":[{"n":3,"why":"..."}]}, numbers 1-based into the list it was shown. Unreadable or out of range = nothing flagged. */
export function parseTriage(text: string, count: number): { n: number; why: string }[] {
  const raw = text.match(/\{[\s\S]*\}/)?.[0];
  if (!raw) return [];
  try {
    const j = JSON.parse(raw) as { wake?: { n?: unknown; why?: unknown }[] };
    const seen = new Set<number>();
    return (Array.isArray(j.wake) ? j.wake : []).flatMap((w) => {
      const n = Number(w?.n);
      if (!Number.isInteger(n) || n < 1 || n > count || seen.has(n)) return [];
      seen.add(n);
      return [{ n, why: String(w?.why ?? "").replace(/[\s|]+/g, " ").trim().slice(0, 160) || "flagged" }]; // no "|": the wake text joins its parts with " | "
    });
  } catch {
    return [];
  }
}

/** The numbered list the triage agent reads. */
export const triageList = (fresh: WireItem[]) => fresh.map((i, k) => `${k + 1}. ${hhmm(i.at)} ${i.source} - ${i.title}`).join("\n");
