import { get, put } from "@vercel/blob";
import { AwsClient } from "aws4fetch";
import { Hono } from "hono";
import { UpstreamError } from "./propr.js";
import { z } from "zod";
import { agentConfigSchema, configPatchSchema, DEFAULT_CONFIG, heartbeatSchema, liveSchema, MAX_HEARTBEAT_BYTES, MAX_TICKS, STALE_MS, tickSchema, tickStatusSchema, type AgentConfig, type AgentStatus, type AgentTick, type AgentView } from "./schema.js";

/** Two JSON-doc operations over a private Blob store; only the backend holds the token. Swappable for tests. */
export interface Store {
  read(name: string): Promise<unknown | null>;
  write(name: string, data: unknown): Promise<void>;
}

export const blobStore: Store = {
  async read(name) {
    const r = await get(name, { access: "private", useCache: false }); // no CDN: a config change must be seen at once
    if (!r || r.statusCode !== 200) return null;
    return JSON.parse(await new Response(r.stream).text());
  },
  async write(name, data) {
    await put(name, JSON.stringify(data), { access: "private", allowOverwrite: true, contentType: "application/json", cacheControlMaxAge: 60 });
  },
};
/** The same two operations on an S3-compatible bucket (the Ample one): no per-operation quota, unlike Blob's 2K advanced ops a month that a 30s heartbeat burns in a day. */
export function s3Store(env = process.env): Store | null {
  const { STATE_S3_ENDPOINT: endpoint, STATE_S3_BUCKET: bucket, STATE_S3_ACCESS_KEY: accessKeyId, STATE_S3_SECRET_KEY: secretAccessKey } = env;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  const aws = new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto" });
  const url = (name: string) => `${endpoint.replace(/\/$/, "")}/${bucket}/state/${name}`;
  return {
    async read(name) {
      const r = await aws.fetch(url(name));
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`state read ${r.status}`);
      return JSON.parse(await r.text());
    },
    async write(name, data) {
      const r = await aws.fetch(url(name), { method: "PUT", body: JSON.stringify(data), headers: { "content-type": "application/json" } });
      if (!r.ok) throw new Error(`state write ${r.status}`);
    },
  };
}
/** Blob is disabled for now (its free advanced-ops quota is spent; it resets on a rolling 30 days): STATE_STORE=blob switches back. Nothing configured = errors, never a silent fallback onto a quota. */
const missingStore: Store = { read: () => Promise.reject(new Error("state store not configured (STATE_S3_*)")), write: () => Promise.reject(new Error("state store not configured (STATE_S3_*)")) };
let store: Store = process.env.STATE_STORE === "blob" ? blobStore : s3Store() ?? missingStore;
export const setStore = (s: Store) => { store = s; };

const CONFIG = "agent/config.json", LIVE = "agent/live.json", STATUS = "agent/status.json", TICKS = "agent/ticks.json";

/** A stored doc, or null when missing / unreadable / invalid (`bad` tells the last two apart from missing). */
async function load<S extends z.ZodType>(name: string, schema: S): Promise<{ value: z.infer<S> | null; bad: boolean }> {
  try {
    const raw = await store.read(name);
    if (raw === null) return { value: null, bad: false };
    const parsed = schema.safeParse(raw);
    if (parsed.success) return { value: parsed.data, bad: false };
  } catch (e) {
    console.error(`${name}: read failed:`, (e as Error).message);
    return { value: null, bad: true };
  }
  console.error(`${name}: stored document is invalid`);
  return { value: null, bad: true };
}

const storedConfigSchema = agentConfigSchema.partial();
// A corrupt config must not silently become "unpaused defaults": fall back paused until the operator saves a good one.
const CORRUPT_CONFIG: AgentConfig = { ...DEFAULT_CONFIG, paused: true };
/** Throws when the store is unreachable (callers answer 5xx, so the agent keeps its last config instead of being told defaults). */
async function readConfig(): Promise<AgentConfig> {
  const raw = await store.read(CONFIG);
  if (raw === null) return DEFAULT_CONFIG;
  const parsed = storedConfigSchema.safeParse(raw);
  if (parsed.success) return { ...DEFAULT_CONFIG, ...parsed.data };
  console.error(`${CONFIG}: stored document is invalid, using paused defaults`);
  return CORRUPT_CONFIG;
}
/** The desk's agent settings for a guard that needs them. A store outage FAILS CLOSED (the order is refused): the guard fields are the user's, not the defaults. */
export async function agentConfigOrFail(): Promise<AgentConfig> {
  try { return await readConfig(); } catch (e) { throw new UpstreamError(503, `Agent settings unavailable (${(e as Error).message.slice(0, 80)}): order refused`); }
}
const ticksDoc = z.array(z.unknown()).transform((a) => a.flatMap((t) => { const p = tickSchema.safeParse(t); return p.success ? [p.data] : []; }));

/** live.json is rewritten when its content changes or the stored copy is LIVE_REFRESH_MS old: a 30s heartbeat no longer means a write every 30s (bucket write quotas), and staleness (5 min) still shows. */
export const LIVE_REFRESH_MS = 3 * 60_000;
type LiveDoc = { receivedAt: string; at?: string; [k: string]: unknown };
export function liveChanged(prev: LiveDoc | null, next: LiveDoc, now: number): boolean {
  if (!prev || now - Date.parse(prev.receivedAt) >= LIVE_REFRESH_MS) return true;
  const strip = ({ receivedAt: _r, at: _a, ...v }: LiveDoc) => JSON.stringify(v);
  return strip(prev) !== strip(next);
}
export const isStale = (status: Pick<AgentStatus, "receivedAt"> | null, now = Date.now()) => !status || now - Date.parse(status.receivedAt) > STALE_MS;

export const agentRoutes = new Hono();

agentRoutes.get("/", async (c) => {
  const [config, live, last, ticks] = await Promise.all([
    readConfig().then((v) => ({ value: v, bad: false }), () => ({ value: DEFAULT_CONFIG, bad: true })),
    load(LIVE, liveSchema), load(STATUS, tickStatusSchema), load(TICKS, ticksDoc),
  ]);
  const errors = Object.entries({ config, live, status: last, ticks }).filter(([, d]) => d.bad).map(([k]) => k);
  const status = live.value && { ...last.value, ...live.value };
  return c.json<AgentView>({ config: config.value, status, ticks: ticks.value ?? [], stale: isStale(live.value), ...(errors.length && { errors }) });
});

agentRoutes.put("/config", async (c) => {
  const patch = configPatchSchema.parse(await c.req.json().catch(() => undefined));
  const config = { ...(await readConfig()), ...patch };
  await store.write(CONFIG, config);
  return c.json({ config });
});

agentRoutes.post("/tick-now", async (c) => {
  const current = await readConfig();
  if (current.paused) return c.json({ error: "Agent is paused: resume it first" }, 409);
  const config = { ...current, tickNowAt: new Date().toISOString() };
  await store.write(CONFIG, config);
  return c.json({ config });
});

// The agent's liveness ping, tick report and config fetch in one call. Light beats (no `wake`) only touch live.json.
agentRoutes.post("/heartbeat", async (c) => {
  const raw = await c.req.text();
  if (Buffer.byteLength(raw) > MAX_HEARTBEAT_BYTES) return c.json({ error: `Heartbeat larger than ${MAX_HEARTBEAT_BYTES} bytes` }, 413);
  let json: unknown;
  try { json = JSON.parse(raw); } catch { return c.json({ error: "body: invalid JSON" }, 400); }
  const { thesis, journalTail, version, wake, budget, events, sessions, regime, degraded, recentEntries, ...rest } = heartbeatSchema.parse(json);

  const [config, prev] = await Promise.all([readConfig(), load(LIVE, liveSchema)]);
  const now = new Date().toISOString();
  // Another host beat within the stale window: two agents are trading. Both sides get told (they alternate here) and pause themselves.
  const other = prev.value && prev.value.host !== rest.host && !isStale(prev.value) ? prev.value : null;
  const conflict = other ? { hosts: [other.host, rest.host], since: prev.value?.conflict?.since ?? now } : undefined;

  if (wake !== undefined) {
    const tick: AgentTick = { ...rest, wake };
    const ticks = (await load(TICKS, ticksDoc)).value ?? [];
    if (!ticks.some((t) => t.at === tick.at && t.host === tick.host)) { // a resent report must not double-count
      await store.write(TICKS, [tick, ...ticks].slice(0, MAX_TICKS)); // newest first
      const last = (await load(STATUS, tickStatusSchema)).value;
      await store.write(STATUS, { lastTick: tick, thesis: thesis ?? last?.thesis, journalTail: journalTail ?? last?.journalTail });
    }
  }
  const live = { receivedAt: now, at: rest.at, host: rest.host, version, ...(conflict && { conflict }), ...(budget && { budget }), ...(events && { events }), ...(sessions && { sessions }), ...(regime && { regime }), ...(degraded && { degraded }), ...(recentEntries && { recentEntries }) };
  if (liveChanged(prev.value, live, Date.parse(now)) || wake !== undefined) await store.write(LIVE, live);
  return c.json({ config, conflict: !!conflict });
});

const WATCHDOG = "agent/watchdog.json";
const watchdogDoc = z.object({ down: z.boolean(), since: z.string() });
export type Push = (title: string, body: string, priority: 3 | 5) => Promise<void>;

/** ntfy push from the desk (topic NTFY_TOPIC). Throws on failure so the scheduler sees a failed run. */
export const ntfyPush: Push = async (title, body, priority) => {
  const topic = process.env.NTFY_TOPIC?.trim();
  if (!topic) throw new Error("NTFY_TOPIC is not set");
  const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, { method: "POST", body, headers: { Title: title, Priority: String(priority), Tags: priority === 5 ? "rotating_light" : "white_check_mark" }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`ntfy ${res.status}`);
};

/** External liveness check: one urgent push when the agent's heartbeat goes stale, one when it returns. State lives in the store so each transition alerts once. */
export async function watchdogCheck(push: Push, now = Date.now()): Promise<{ stale: boolean; alerted: boolean }> {
  const live = await load(LIVE, liveSchema);
  if (live.bad) throw new Error("live.json unreadable");
  const stale = isStale(live.value, now);
  const prev = (await load(WATCHDOG, watchdogDoc)).value ?? { down: false, since: new Date(now).toISOString() };
  if (stale === prev.down) return { stale, alerted: false };
  const last = live.value ? `last heartbeat ${live.value.receivedAt.slice(11, 16)}Z` : "no heartbeat on record";
  if (stale) await push("Propr agent is DOWN", `No heartbeat for over ${Math.round(STALE_MS / 60000)} min (${last}). Resting orders keep their exchange-side stops; nothing is being managed.`, 5);
  else await push("Propr agent is back", `Heartbeat resumed (${last}); it was down since ${prev.since.slice(11, 16)}Z.`, 3);
  await store.write(WATCHDOG, { down: stale, since: new Date(now).toISOString() });
  return { stale, alerted: true };
}
