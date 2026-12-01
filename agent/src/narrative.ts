export const NARRATIVE_GROUPS = ["indices", "gold", "oil"] as const;
export type NarrativeGroup = (typeof NARRATIVE_GROUPS)[number];
export const DIGEST_MAX_CHARS = 1800;
export const MAX_HEADLINES = 8;

export interface Narrative { group: NarrativeGroup; theme: string; status: string }

/** `NARRATIVE: <group> - <dominant theme> - <strengthening|steady|fading|flipped vs previous>`; one per group, first one wins. */
export function parseNarratives(text: string): Narrative[] {
  const out = new Map<NarrativeGroup, Narrative>();
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^NARRATIVE:\s*([a-z]+)\s+-\s+(.+?)\s+-\s+([a-z][a-z ]*)$/i);
    const group = m?.[1]!.toLowerCase() as NarrativeGroup | undefined;
    if (!m || !group || !NARRATIVE_GROUPS.includes(group) || out.has(group)) continue;
    out.set(group, { group, theme: m[2]!.trim(), status: m[3]!.trim().toLowerCase() });
  }
  return [...out.values()];
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Groups whose narrative flipped (the model says so, or its theme differs from the previous digest's). Nothing to compare = no flips. */
export function narrativeFlips(previous: string | null, current: string): NarrativeGroup[] {
  if (!previous) return [];
  const before = new Map(parseNarratives(previous).map((n) => [n.group, n]));
  return parseNarratives(current).flatMap((n) => {
    const was = before.get(n.group);
    return n.status.startsWith("flipped") || (was !== undefined && norm(was.theme) !== norm(n.theme)) ? [n.group] : [];
  });
}

export const MAX_EVENT_LINES = 6;

/** What is stored: the NARRATIVE lines first (they must survive any truncation), then the EVENT lines, then at most 8 headlines, within DIGEST_MAX_CHARS. */
export function assembleDigest(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const keep = new Set(parseNarratives(text).map((n) => n.group));
  const narrative = lines.filter((l) => /^NARRATIVE:/i.test(l) && parseNarratives(l).some((n) => keep.has(n.group))).slice(0, NARRATIVE_GROUPS.length);
  const events = lines.filter((l) => /^EVENT:/i.test(l)).slice(0, MAX_EVENT_LINES);
  const headlines = lines.filter((l) => !/^(NARRATIVE|EVENT):/i.test(l)).slice(0, MAX_HEADLINES);
  return [...narrative, ...events, ...headlines].join("\n").slice(0, DIGEST_MAX_CHARS);
}

/** The digest without its EVENT lines (those are shown separately, from the ledger). */
export const withoutEvents = (digest: string) => digest.split("\n").filter((l) => !/^EVENT:/i.test(l)).join("\n");
