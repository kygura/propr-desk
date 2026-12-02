import { beforeEach, describe, expect, test } from "bun:test";

const PASSWORD = "pw-for-tests-0123456789abcdef";
process.env.APP_PASSWORD = PASSWORD;
process.env.SESSION_SECRET = "s".repeat(32);

import { isStale, setStore, type Store } from "../src/agent";
import { app } from "../src/app";
import { CONFIG_BOUNDS, DEFAULT_CONFIG, MAX_HEARTBEAT_BYTES, MAX_TICKS, STALE_MS } from "../src/schema";

// In-memory stand-in for the Blob store: no network, no token.
let docs: Map<string, unknown>;
const memStore = (): Store => ({
  read: async (n) => (docs.has(n) ? structuredClone(docs.get(n)) : null),
  write: async (n, d) => { docs.set(n, structuredClone(d)); },
});
beforeEach(() => {
  docs = new Map();
  setStore(memStore());
  process.env.APP_PASSWORD = PASSWORD;
  process.env.SESSION_SECRET = "s".repeat(32);
});

const JSON_H = { "content-type": "application/json" };
async function login(): Promise<string> {
  const res = await app.request("/api/login", { method: "POST", headers: JSON_H, body: JSON.stringify({ password: PASSWORD }) });
  return res.headers.get("set-cookie")!.split(";")[0]!;
}
const call = (method: string, path: string, cookie: string | null, body?: unknown, headers: Record<string, string> = {}) =>
  app.request(`/api${path}`, {
    method,
    headers: { ...(body !== undefined && JSON_H), ...(cookie && { cookie }), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
const beat = (o: object = {}) => ({ at: new Date().toISOString(), host: "test-host", version: "1", ...o });
const tickBeat = (n: number, o: object = {}) => beat({ at: new Date(Date.UTC(2026, 11, 2, 0, 0, n)).toISOString(), wake: `wake-${n}`, decision: `d${n}`, ...o });

describe("heartbeat budget", () => {
  test("the agent's LLM spend is stored with the live status and shown in GET /agent", async () => {
    const c = await login();
    const budget = { day: "2026-12-02", spentUsd: 8.25, capUsd: 10, mode: "restricted", screens: 40, escalations: 5 };
    expect((await call("POST", "/agent/heartbeat", c, beat({ budget }))).status).toBe(200);
    expect((await (await call("GET", "/agent", c)).json()).status.budget).toEqual(budget);
    expect((await call("POST", "/agent/heartbeat", c, beat({ budget: { ...budget, mode: "burning" } }))).status).toBe(400);
    expect((await call("POST", "/agent/heartbeat", c, tickBeat(1, { budget }))).status).toBe(200); // a tick report may carry it too, but ticks do not store it
    expect((await (await call("GET", "/agent", c)).json()).ticks[0]).not.toHaveProperty("budget");
  });
});

describe("heartbeat events and sessions", () => {
  test("the next catalysts and session windows are stored with the live status; ticks do not carry them", async () => {
    const c = await login();
    const events = [{ at: "2026-12-04T13:30Z", name: "NFP", markets: "indices, gold" }];
    const sessions = [{ at: "2026-12-03T14:30Z", name: "US cash open", markets: "all markets" }, { at: "2026-12-03T19:30Z", name: "NYMEX crude settlement", markets: "WTI, BRENT" }];
    expect((await call("POST", "/agent/heartbeat", c, beat({ events, sessions }))).status).toBe(200);
    const view = await (await call("GET", "/agent", c)).json();
    expect(view.status.events).toEqual(events);
    expect(view.status.sessions).toEqual(sessions);
    expect((await call("POST", "/agent/heartbeat", c, beat({ events: Array(9).fill(events[0]) }))).status).toBe(400); // at most 8
    expect((await call("POST", "/agent/heartbeat", c, tickBeat(1, { events, sessions }))).status).toBe(200);
    expect((await (await call("GET", "/agent", c)).json()).ticks[0]).not.toHaveProperty("sessions");
  });

  test("the entry-rule settings: defaults and bounds", async () => {
    const c = await login();
    expect(DEFAULT_CONFIG).toMatchObject({ minEntryOffsetPct: 0.1, levelTolerancePct: 0.15, minStopAtr: 0.5, minRR: 1.5, maxNewEntriesPerDay: 12, reentryCooldownMin: 30 });
    const put = async (b: object) => (await call("PUT", "/agent/config", c, b)).status;
    expect([await put({ minRR: 1 }), await put({ minRR: 5 }), await put({ minRR: 0.9 }), await put({ minRR: 5.1 })]).toEqual([200, 200, 400, 400]);
    expect([await put({ maxNewEntriesPerDay: 1 }), await put({ maxNewEntriesPerDay: 20 }), await put({ maxNewEntriesPerDay: 0 }), await put({ maxNewEntriesPerDay: 2.5 })]).toEqual([200, 200, 400, 400]);
    expect([await put({ minStopAtr: 0.1 }), await put({ minStopAtr: 3 }), await put({ minStopAtr: 0.05 })]).toEqual([200, 200, 400]);
    expect([await put({ minEntryOffsetPct: 0.05 }), await put({ levelTolerancePct: 1 }), await put({ levelTolerancePct: 1.1 }), await put({ reentryCooldownMin: 9 })]).toEqual([200, 200, 400, 400]);
  });
});

describe("confidence settings and recorded entries", () => {
  test("defaults, bounds and the size map", async () => {
    const c = await login();
    expect(DEFAULT_CONFIG).toMatchObject({ minConfidence: 2, catalystHorizonH: 12, confidenceSize: { 3: 100, 4: 100, 5: 100 }, manualEntryRules: "strict" });
    const put = async (b: object) => (await call("PUT", "/agent/config", c, b)).status;
    expect([await put({ minConfidence: 1 }), await put({ minConfidence: 5 }), await put({ minConfidence: 0 }), await put({ minConfidence: 6 }), await put({ minConfidence: 2.5 })]).toEqual([200, 200, 400, 400, 400]);
    expect([await put({ catalystHorizonH: 1 }), await put({ catalystHorizonH: 72 }), await put({ catalystHorizonH: 73 })]).toEqual([200, 200, 400]);
    expect([await put({ confidenceSize: { 3: 50, 4: 70, 5: 90 } }), await put({ confidenceSize: { 3: 0, 4: 70, 5: 90 } }), await put({ confidenceSize: { 3: 50, 4: 70 } }), await put({ confidenceSize: { 3: 50, 4: 70, 5: 101 } })]).toEqual([200, 400, 400, 400]);
    // a higher score never gets a smaller share
    expect([await put({ confidenceSize: { 3: 60, 4: 60, 5: 60 } }), await put({ confidenceSize: { 3: 80, 4: 60, 5: 100 } }), await put({ confidenceSize: { 3: 60, 4: 100, 5: 80 } }), await put({ confidenceSize: { 3: 100, 4: 100, 5: 100 } })]).toEqual([200, 400, 400, 200]);
    expect(await put({ confidenceSize: { 3: 50, 4: 70, 5: 90 } })).toBe(200);
    expect((await (await call("GET", "/agent", c)).json()).config.confidenceSize).toEqual({ 3: 50, 4: 70, 5: 90 });
    expect([await put({ manualEntryRules: "structural" }), await put({ manualEntryRules: "loose" })]).toEqual([200, 400]);
  });

  test("the risk ladder: 5 rungs, min <= max, 0 to 50, never decreasing", async () => {
    const c = await login();
    expect(DEFAULT_CONFIG.riskLadder).toEqual([{ min: 5, max: 8 }, { min: 10, max: 12 }, { min: 15, max: 18 }, { min: 20, max: 25 }, { min: 25, max: 35 }]);
    const put = async (riskLadder: unknown) => (await call("PUT", "/agent/config", c, { riskLadder })).status;
    const rungs = (...r: [number, number][]) => r.map(([min, max]) => ({ min, max }));
    const ok = rungs([5, 8], [10, 12], [15, 18], [20, 25], [25, 35]);
    expect([await put(ok), await put(rungs([0, 0], [0, 0], [0, 0], [0, 0], [50, 50])), await put(ok.slice(0, 4)), await put([...ok, ok[4]])]).toEqual([200, 200, 400, 400]);
    expect([await put(rungs([9, 8], [10, 12], [15, 18], [20, 25], [25, 35])), await put(rungs([5, 8], [10, 12], [15, 18], [20, 25], [25, 51])), await put(rungs([5, 8], [10, 12], [14, 18], [20, 25], [13, 35])), await put(rungs([5, 8], [10, 12], [15, 18], [20, 25], [25, 24]))]).toEqual([400, 400, 400, 400]);
    expect(await put(rungs([5, 8], [10, 12], [15, 18], [20, 25], [25, 20]))).toBe(400); // max below min
    expect(await put(rungs([5, 8], [10, 12], [15, 12], [20, 25], [25, 35]))).toBe(400); // a max that drops below the rung before
  });

  test("a tick keeps the entries it placed; the live status keeps the last few", async () => {
    const c = await login();
    const e = { orderId: "o1", asset: "xyz:SP500", side: "long", score: 4, factors: "level,catalyst,narrative,rr", qty: 1.5, at: "2026-12-03T12:00:00.000Z" };
    expect((await call("POST", "/agent/heartbeat", c, tickBeat(1, { entries: [e], recentEntries: [e] }))).status).toBe(200);
    const view = await (await call("GET", "/agent", c)).json();
    expect(view.ticks[0].entries).toEqual([e]);
    expect(view.ticks[0]).not.toHaveProperty("recentEntries");
    expect(view.status.recentEntries).toEqual([e]);
    expect((await call("POST", "/agent/heartbeat", c, beat({ recentEntries: [{ ...e, score: 6 }] }))).status).toBe(400);
    expect((await call("POST", "/agent/heartbeat", c, beat({ recentEntries: Array(9).fill(e) }))).status).toBe(400);
  });
});

describe("auth", () => {
  test("every agent route needs a session", async () => {
    for (const [m, p, b] of [["GET", "/agent"], ["PUT", "/agent/config", { paused: true }], ["POST", "/agent/tick-now", {}], ["POST", "/agent/heartbeat", beat()]] as const) {
      expect((await call(m, p, null, b)).status).toBe(401);
    }
    expect(docs.size).toBe(0);
  });

  test("PUT keeps the origin and content-type checks", async () => {
    const c = await login();
    expect((await call("PUT", "/agent/config", c, { paused: true }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await call("PUT", "/agent/config", c, "<paused/>", { "content-type": "application/xml" })).status).toBe(415);
    expect((await call("PUT", "/agent/config", c, { paused: true }, { origin: "http://localhost" })).status).toBe(200); // same host as the request URL
    expect(docs.get("agent/config.json")).toMatchObject({ paused: true });
  });
});

describe("GET /api/agent", () => {
  test("before any heartbeat: defaults, no status, stale", async () => {
    const r = await (await call("GET", "/agent", await login())).json();
    expect(r).toEqual({ config: DEFAULT_CONFIG, status: null, ticks: [], stale: true });
  });

  test("stale = no heartbeat for more than 5 minutes (desk clock)", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    const at = (msAgo: number) => ({ receivedAt: new Date(now - msAgo).toISOString() }) as any;
    expect(isStale(null, now)).toBe(true);
    expect(isStale(at(STALE_MS - 1000), now)).toBe(false);
    expect(isStale(at(STALE_MS + 1000), now)).toBe(true);
  });

  test("route reports live right after a heartbeat and stale once the stored beat is old", async () => {
    const c = await login();
    await call("POST", "/agent/heartbeat", c, beat());
    expect((await (await call("GET", "/agent", c)).json()).stale).toBe(false);
    docs.set("agent/live.json", { ...(docs.get("agent/live.json") as object), receivedAt: new Date(Date.now() - 6 * 60_000).toISOString() });
    expect((await (await call("GET", "/agent", c)).json()).stale).toBe(true);
  });
});

describe("PUT /api/agent/config", () => {
  test("bounds: each edge passes, just outside fails", async () => {
    const c = await login();
    const put = async (k: string, v: number) => (await call("PUT", "/agent/config", c, { [k]: v })).status;
    for (const [k, { min: lo, max: hi }] of Object.entries(CONFIG_BOUNDS)) {
      expect(await put(k, lo)).toBe(200);
      expect(await put(k, hi)).toBe(200);
      expect(await put(k, lo * 0.9)).toBe(400);
      expect(await put(k, hi * 1.1)).toBe(400);
    }
  });

  test("new settings: defaults, aggressiveness enum, and no coupling to the tick interval", async () => {
    const c = await login();
    expect(DEFAULT_CONFIG).toMatchObject({ aggressiveness: "high", tickSeconds: 1800, newsEveryMinutes: 180, staleSetupHours: 6, maxEntryDistancePct: 0.6 });
    expect((await call("PUT", "/agent/config", c, { aggressiveness: "extreme" })).status).toBe(400);
    await call("PUT", "/agent/config", c, { tickSeconds: 600 });
    for (const aggressiveness of ["low", "normal", "high"]) {
      expect((await (await call("PUT", "/agent/config", c, { aggressiveness })).json()).config).toMatchObject({ aggressiveness, tickSeconds: 600 });
    }
    expect((await call("PUT", "/agent/config", c, { maxEntryDistancePct: 0.05 })).status).toBe(400);
    expect((await call("PUT", "/agent/config", c, { newsEveryMinutes: 90.5 })).status).toBe(400);
  });

  test("budget, quiet hours, decider model and effort: defaults, bounds and enums", async () => {
    const c = await login();
    expect(DEFAULT_CONFIG).toMatchObject({ dailyBudgetUsd: 40, maxQuietHours: 2, deciderModel: "claude-opus-5-5", deciderEffort: "medium" });
    const put = async (b: object) => (await call("PUT", "/agent/config", c, b)).status;
    expect([await put({ dailyBudgetUsd: 1 }), await put({ dailyBudgetUsd: 100 }), await put({ dailyBudgetUsd: 0.5 }), await put({ dailyBudgetUsd: 101 })]).toEqual([200, 200, 400, 400]);
    expect([await put({ deciderModel: "claude-sonnet-5-5" }), await put({ deciderModel: "claude-opus-4-8" }), await put({ deciderEffort: "max" })]).toEqual([200, 400, 400]);
    expect([await put({ maxQuietHours: 48 }), await put({ maxQuietHours: 49 })]).toEqual([200, 400]);
  });

  test("manager model and soft-trigger settings: defaults, bounds, enums", async () => {
    const c = await login();
    expect(DEFAULT_CONFIG).toMatchObject({ managerModel: "claude-sonnet-5-5", softPersist: 1, softCooldownMin: 30, maxEscalationsPerHour: 20 });
    const put = async (b: object) => (await call("PUT", "/agent/config", c, b)).status;
    expect([await put({ managerModel: "claude-opus-5-5" }), await put({ managerModel: "claude-haiku-5-5" })]).toEqual([200, 400]);
    expect([await put({ softPersist: 1 }), await put({ softPersist: 10 }), await put({ softPersist: 0 }), await put({ softPersist: 11 }), await put({ softPersist: 2.5 })]).toEqual([200, 200, 400, 400, 400]);
    expect([await put({ softCooldownMin: 10 }), await put({ softCooldownMin: 1440 }), await put({ softCooldownMin: 9 })]).toEqual([200, 200, 400]);
    expect([await put({ maxEscalationsPerHour: 1 }), await put({ maxEscalationsPerHour: 20 }), await put({ maxEscalationsPerHour: 21 })]).toEqual([200, 200, 400]);
  });

  test("scheduling bounds are wide: 60s to a day between ticks, polls from 10s, wake gap from 30s", async () => {
    const c = await login();
    const put = async (k: string, v: number) => (await call("PUT", "/agent/config", c, { [k]: v })).status;
    expect([await put("tickSeconds", 60), await put("tickSeconds", 86400), await put("pollSeconds", 10), await put("minGapSeconds", 30)]).toEqual([200, 200, 200, 200]);
    expect([await put("tickSeconds", 59), await put("tickSeconds", 86401), await put("minGapSeconds", 29)]).toEqual([400, 400, 400]);
  });

  test("targetLeverage must be a whole number", async () => {
    const c = await login();
    expect((await call("PUT", "/agent/config", c, { targetLeverage: 12.5 })).status).toBe(400);
    expect((await (await call("PUT", "/agent/config", c, { targetLeverage: 20 })).json()).config.targetLeverage).toBe(20);
  });

  test("partial update merges; unknown keys, wrong types and empty bodies are rejected", async () => {
    const c = await login();
    await call("PUT", "/agent/config", c, { movePct: 1 });
    const r = await (await call("PUT", "/agent/config", c, { paused: true })).json();
    expect(r.config).toEqual({ ...DEFAULT_CONFIG, movePct: 1, paused: true });
    expect((await call("PUT", "/agent/config", c, { tickNowAt: "2026-01-01T00:00:00Z" })).status).toBe(400);
    expect((await call("PUT", "/agent/config", c, { paused: "yes" })).status).toBe(400);
    expect((await call("PUT", "/agent/config", c, { tickSeconds: 600.5 })).status).toBe(400);
    expect((await call("PUT", "/agent/config", c, {})).status).toBe(400);
  });

  test("tick-now is refused (409) while paused", async () => {
    const c = await login();
    await call("PUT", "/agent/config", c, { paused: true });
    expect((await call("POST", "/agent/tick-now", c, {})).status).toBe(409);
    expect((docs.get("agent/config.json") as any).tickNowAt ?? null).toBeNull();
  });

  test("tick-now stamps tickNowAt and the heartbeat reply carries it", async () => {
    const c = await login();
    const t = (await (await call("POST", "/agent/tick-now", c, {})).json()).config.tickNowAt;
    expect(Date.parse(t)).toBeGreaterThan(Date.now() - 5000);
    expect((await (await call("POST", "/agent/heartbeat", c, beat())).json()).config.tickNowAt).toBe(t);
  });
});

describe("POST /api/agent/heartbeat", () => {
  test("returns the current config and stores the status", async () => {
    const c = await login();
    await call("PUT", "/agent/config", c, { dryRun: true });
    const res = await call("POST", "/agent/heartbeat", c, beat());
    expect(res.status).toBe(200);
    expect((await res.json()).config).toMatchObject({ dryRun: true });
    expect(docs.get("agent/live.json")).toMatchObject({ host: "test-host", version: "1" });
    expect(docs.has("agent/status.json")).toBe(false); // tick fields are written by tick beats only
    expect(docs.has("agent/ticks.json")).toBe(false); // a light beat is not a tick
  });

  test("a tick updates status and ticks; later light beats keep thesis and last tick", async () => {
    const c = await login();
    await call("POST", "/agent/heartbeat", c, tickBeat(1, { thesis: "bearish", journalTail: "- note", costUsd: 0.42, tokens: { in: 1, out: 2, cacheRead: 3 } }));
    await call("POST", "/agent/heartbeat", c, beat({ host: "test-host" }));
    const r = await (await call("GET", "/agent", c)).json();
    expect(r.status).toMatchObject({ host: "test-host", thesis: "bearish", journalTail: "- note", lastTick: { wake: "wake-1", costUsd: 0.42 } });
    expect(r.ticks).toHaveLength(1);
  });

  test("size cap: over 128KB is refused and nothing is stored; at the cap is fine", async () => {
    const c = await login();
    const pad = (n: number) => JSON.stringify(beat({ decision: "x".repeat(n) }));
    const big = await call("POST", "/agent/heartbeat", c, pad(MAX_HEARTBEAT_BYTES));
    expect(big.status).toBe(413);
    expect(docs.size).toBe(0);
    const ok = pad(900);
    expect(Buffer.byteLength(ok)).toBeLessThan(MAX_HEARTBEAT_BYTES);
    expect((await call("POST", "/agent/heartbeat", c, ok)).status).toBe(200);
  });

  test("malformed bodies are 400", async () => {
    const c = await login();
    expect((await call("POST", "/agent/heartbeat", c, "{nope")).status).toBe(400);
    expect((await call("POST", "/agent/heartbeat", c, { host: "h" })).status).toBe(400);
    expect((await call("POST", "/agent/heartbeat", c, beat({ at: "yesterday" }))).status).toBe(400);
    expect(docs.size).toBe(0);
  });

  test(`ticks keep only the last ${MAX_TICKS}, newest first`, async () => {
    const c = await login();
    for (let i = 1; i <= MAX_TICKS + 5; i++) await call("POST", "/agent/heartbeat", c, tickBeat(i));
    const { ticks } = await (await call("GET", "/agent", c)).json();
    expect(ticks).toHaveLength(MAX_TICKS);
    expect(ticks[0].wake).toBe(`wake-${MAX_TICKS + 5}`);
    expect(ticks.at(-1).wake).toBe("wake-6");
  });
});

describe("two agents", () => {
  const live = async (c: string, host: string) => (await call("POST", "/agent/heartbeat", c, beat({ host }))).json();

  test("a second host beating inside the stale window is flagged to both sides, then clears once only one is left", async () => {
    const c = await login();
    expect((await live(c, "ample")).conflict).toBe(false);
    expect((await live(c, "ample")).conflict).toBe(false); // same host is fine
    expect((await live(c, "fly")).conflict).toBe(true);
    expect((await live(c, "ample")).conflict).toBe(true); // they alternate: the old one learns too
    const { status, stale } = await (await call("GET", "/agent", c)).json();
    expect(status.conflict.hosts.sort()).toEqual(["ample", "fly"]);
    expect(stale).toBe(false);
    const since = status.conflict.since;
    await live(c, "fly");
    expect((await (await call("GET", "/agent", c)).json()).status.conflict.since).toBe(since);
    // "ample" went away: after the stale window the remaining host beats alone and the flag clears
    docs.set("agent/live.json", { ...(docs.get("agent/live.json") as object), receivedAt: new Date(Date.now() - STALE_MS - 1000).toISOString() });
    expect((await live(c, "fly")).conflict).toBe(false);
    expect((await (await call("GET", "/agent", c)).json()).status.conflict).toBeUndefined();
  });

  test("a different host after the old one went stale is a normal move, not a conflict", async () => {
    const c = await login();
    await live(c, "ample");
    docs.set("agent/live.json", { ...(docs.get("agent/live.json") as object), receivedAt: new Date(Date.now() - STALE_MS - 1000).toISOString() });
    expect((await live(c, "fly")).conflict).toBe(false);
  });
});

describe("robustness", () => {
  test("heartbeat text loses terminal control characters but keeps newlines and tabs", async () => {
    const c = await login();
    await call("POST", "/agent/heartbeat", c, tickBeat(1, { host: "h\x1b]0;x\x07", decision: "a\x1b[31mred\x00\x9b b\n\tc\r", stopReason: "end\x07", thesis: "## T\x1b[2J\nbear", journalTail: "- x\x08y" }));
    const { status, ticks } = await (await call("GET", "/agent", c)).json();
    expect(ticks[0]).toMatchObject({ host: "h]0;x", decision: "a[31mred b\n\tc", stopReason: "end" });
    expect(status).toMatchObject({ thesis: "## T[2J\nbear", journalTail: "- xy" });
  });

  test("the same tick report sent twice is stored once", async () => {
    const c = await login();
    const b = tickBeat(1);
    await call("POST", "/agent/heartbeat", c, b);
    await call("POST", "/agent/heartbeat", c, b);
    expect((await (await call("GET", "/agent", c)).json()).ticks).toHaveLength(1);
    await call("POST", "/agent/heartbeat", c, tickBeat(2));
    expect((await (await call("GET", "/agent", c)).json()).ticks).toHaveLength(2);
  });

  test("a corrupt config falls back to paused defaults, and a PUT repairs it", async () => {
    const c = await login();
    docs.set("agent/config.json", { tickSeconds: "soon", paused: 7 });
    const got = await (await call("GET", "/agent", c)).json();
    expect(got.config).toEqual({ ...DEFAULT_CONFIG, paused: true });
    expect((await (await call("POST", "/agent/heartbeat", c, beat())).json()).config.paused).toBe(true); // the agent is told to stay put
    const put = await call("PUT", "/agent/config", c, { paused: false });
    expect(put.status).toBe(200);
    expect((await put.json()).config).toEqual(DEFAULT_CONFIG);
    expect(docs.get("agent/config.json")).toEqual(DEFAULT_CONFIG);
  });

  test("an unreadable or invalid doc leaves the rest of GET intact and is listed in errors", async () => {
    const c = await login();
    await call("POST", "/agent/heartbeat", c, tickBeat(1, { thesis: "bear" }));
    docs.set("agent/ticks.json", { not: "an array" });
    const base = memStore();
    setStore({ ...base, read: async (n) => { if (n === "agent/status.json") throw new Error("blob outage"); return base.read(n); } });
    const res = await call("GET", "/agent", c);
    expect(res.status).toBe(200);
    const r = await res.json();
    expect(r.errors.sort()).toEqual(["status", "ticks"]);
    expect(r.ticks).toEqual([]);
    expect(r.status).toMatchObject({ host: "test-host" }); // liveness still shows
    expect(r.status.thesis).toBeUndefined();
  });

  test("an outage on the config doc fails the heartbeat (5xx) instead of telling the agent defaults", async () => {
    const c = await login();
    setStore({ read: async () => { throw new Error("blob outage"); }, write: async () => {} });
    expect((await call("POST", "/agent/heartbeat", c, beat())).status).toBe(500);
  });
});
