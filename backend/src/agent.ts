import { get, put } from "@vercel/blob";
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
let store: Store = blobStore;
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
  await store.write(LIVE, { receivedAt: now, at: rest.at, host: rest.host, version, ...(conflict && { conflict }), ...(budget && { budget }), ...(events && { events }), ...(sessions && { sessions }), ...(regime && { regime }), ...(degraded && { degraded }), ...(recentEntries && { recentEntries }) });
  return c.json({ config, conflict: !!conflict });
});
