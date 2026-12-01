import { readFileSync } from "node:fs";
import { join } from "node:path";
import { labelOf } from "../../backend/src/assets.js";

export interface Alert { title: string; body: string; priority: "urgent" | "high" | "default"; tags?: string[] }
/** ntfy priorities: 5 urgent, 4 high, 3 default. */
export const PRIORITY = { urgent: "5", high: "4", default: "3" } as const;
export const DEDUPE_MS = 5 * 60_000;

/** An alert carries asset labels, sides, quantities, prices, leverage and P&L only: anything that looks like an id, a urn, a URL or a key is cut as a last safety net. */
export const scrub = (s: string) =>
  s.replace(/\burn:\S+/gi, "").replace(/https?:\/\/\S+/gi, "").replace(/\b(?:order|position|account)?[ _]?id\s*[=:]\s*\S+/gi, "").replace(/\b[A-Za-z0-9_-]{24,}\b/g, "").replace(/\s+/g, " ").trim();
const header = (s: string) => scrub(s).replace(/[^\x20-\x7e]/g, "?"); // HTTP header values must be plain ASCII

let warned = false;
let dryNow: () => boolean = () => false;
/** The agent's dry-run switch: a dry run still sends, with "[DRY]" in the title. */
export const setNotifyDry = (f: () => boolean) => { dryNow = f; };

/** The ntfy topic: NTFY_TOPIC, else the trimmed contents of ${AGENT_STATE_DIR}/ntfy_topic (the service definition sets env, no .env file). Null = alerts are off. */
export function ntfyTopic(env: Record<string, string | undefined> = process.env): string | null {
  // Never from a test run: `bun test` auto-loads .env, and a real topic there turned simulated failures into real phone alerts.
  if (env.NODE_ENV === "test" && env === process.env) return null;
  const fromEnv = env.NTFY_TOPIC?.trim();
  if (fromEnv) return fromEnv;
  try {
    const t = readFileSync(join(env.AGENT_STATE_DIR ?? new URL("..", import.meta.url).pathname, "ntfy_topic"), "utf8").trim();
    return t || null;
  } catch {
    return null;
  }
}

const recent = new Map<string, number>();
export const resetNotify = () => { recent.clear(); warned = false; };

export interface SendDeps { topic?: string | null; url?: string; fetch?: typeof fetch; now?: number; dry?: boolean }

/** Send one alert; resolves with what happened and never throws. An identical title and body within 5 minutes is sent once. */
export async function sendAlert(a: Alert, d: SendDeps = {}): Promise<"sent" | "off" | "deduped" | "failed"> {
  try {
    const topic = d.topic === undefined ? ntfyTopic() : d.topic;
    if (!topic) {
      if (!warned) { warned = true; console.log("ntfy: no NTFY_TOPIC and no ntfy_topic file in the state dir: phone alerts are off"); }
      return "off";
    }
    const now = d.now ?? Date.now(), title = `${(d.dry ?? dryNow()) ? "[DRY] " : ""}${a.title}`, body = scrub(a.body);
    const key = `${title}\n${body}`;
    for (const [k, t] of recent) if (now - t >= DEDUPE_MS) recent.delete(k);
    if (recent.has(key)) return "deduped";
    recent.set(key, now);
    const res = await (d.fetch ?? fetch)(`${d.url ?? process.env.NTFY_URL ?? "https://ntfy.sh"}/${encodeURIComponent(topic)}`, {
      method: "POST",
      headers: { Title: header(title), Priority: PRIORITY[a.priority], ...(a.tags?.length && { Tags: a.tags.map(header).join(",") }) },
      body,
      signal: AbortSignal.timeout(5_000),
    });
    return res.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}

/** Fire and forget. */
export const notify = (a: Alert): void => { void sendAlert(a); };

const fmt = (n: number | string | undefined | null, d = 2) => (n === undefined || n === null || !Number.isFinite(Number(n)) ? "-" : Number(n).toFixed(d).replace(/\.?0+$/, ""));

/** The HIGH alert for a position diff wake ("position opened: xyz:SP500 short - -> 66.435"), from what the poll already holds: current price, entry and P&L. Null for any other wake. */
export function positionAlert(reason: string, mids: Record<string, number | undefined>, positions: { asset: string; positionSide: string; entryPrice: string; unrealizedPnl: string }[], lastPnl: Record<string, number>): Alert | null {
  const m = reason.match(/^position (opened|closed|changed): (\S+) (long|short) (\S+) -> (\S+)(?: \(.*\))?$/);
  if (!m) return null;
  const [, what, asset, side, was, now] = m as unknown as [string, "opened" | "closed" | "changed", string, string, string, string];
  const label = labelOf(asset), mid = mids[asset], p = positions.find((x) => x.asset === asset && x.positionSide === side);
  const price = `price ${fmt(mid)}`;
  if (what === "opened") return { priority: "high", tags: ["chart_with_upwards_trend"], title: `${label} ${side} opened`, body: `qty ${fmt(now, 4)}${p ? ` @ ${fmt(p.entryPrice)}` : ""}, ${price}, uPnL ${fmt(p?.unrealizedPnl)}` };
  if (what === "closed") return { priority: "high", tags: ["checkered_flag"], title: `${label} ${side} closed`, body: `was qty ${fmt(was, 4)}, ${price}, last uPnL ${fmt(lastPnl[`${asset} ${side}`])}` };
  return { priority: "high", tags: ["arrows_counterclockwise"], title: `${label} ${side} changed`, body: `qty ${fmt(was, 4)} -> ${fmt(now, 4)}${p ? ` @ ${fmt(p.entryPrice)}` : ""}, ${price}, uPnL ${fmt(p?.unrealizedPnl)}` };
}
