import { get, put } from "@vercel/blob";
import { Hono } from "hono";
import { configPatchSchema, DEFAULT_CONFIG, heartbeatSchema, MAX_HEARTBEAT_BYTES, MAX_TICKS, STALE_MS, type AgentConfig, type AgentStatus, type AgentTick, type AgentView } from "./schema.js";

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

const CONFIG = "agent/config.json", STATUS = "agent/status.json", TICKS = "agent/ticks.json";
const readConfig = async (): Promise<AgentConfig> => ({ ...DEFAULT_CONFIG, ...((await store.read(CONFIG)) as object | null) });
const readTicks = async () => ((await store.read(TICKS)) as AgentTick[] | null) ?? [];

export const isStale = (status: AgentStatus | null, now = Date.now()) => !status || now - Date.parse(status.receivedAt) > STALE_MS;

export const agentRoutes = new Hono();

agentRoutes.get("/", async (c) => {
  const [config, status, ticks] = await Promise.all([readConfig(), store.read(STATUS) as Promise<AgentStatus | null>, readTicks()]);
  return c.json<AgentView>({ config, status, ticks, stale: isStale(status) });
});

agentRoutes.put("/config", async (c) => {
  const patch = configPatchSchema.parse(await c.req.json().catch(() => undefined));
  const config = { ...(await readConfig()), ...patch };
  await store.write(CONFIG, config);
  return c.json({ config });
});

agentRoutes.post("/tick-now", async (c) => {
  const config = { ...(await readConfig()), tickNowAt: new Date().toISOString() };
  await store.write(CONFIG, config);
  return c.json({ config });
});

// The agent's liveness ping, tick report and config fetch in one call. Light beats (no `wake`) only refresh liveness.
agentRoutes.post("/heartbeat", async (c) => {
  const raw = await c.req.text();
  if (Buffer.byteLength(raw) > MAX_HEARTBEAT_BYTES) return c.json({ error: `Heartbeat larger than ${MAX_HEARTBEAT_BYTES} bytes` }, 413);
  let json: unknown;
  try { json = JSON.parse(raw); } catch { return c.json({ error: "body: invalid JSON" }, 400); }
  const { thesis, journalTail, version, wake, ...rest } = heartbeatSchema.parse(json);

  const [config, prev] = await Promise.all([readConfig(), store.read(STATUS) as Promise<AgentStatus | null>]);
  const status: AgentStatus = { ...prev, receivedAt: new Date().toISOString(), at: rest.at, host: rest.host, version };
  if (wake !== undefined) {
    const tick: AgentTick = { ...rest, wake };
    status.lastTick = tick;
    if (thesis !== undefined) status.thesis = thesis;
    if (journalTail !== undefined) status.journalTail = journalTail;
    await store.write(TICKS, [tick, ...(await readTicks())].slice(0, MAX_TICKS)); // newest first
  }
  await store.write(STATUS, status);
  return c.json({ config });
});
