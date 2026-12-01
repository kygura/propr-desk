import { afterEach, beforeEach, expect, test } from "bun:test";
import type { AgentConfig } from "../../client/src/index.js";
import { DEFAULT_CONFIG } from "../../backend/src/schema.js";
import { BEAT_MS, createControl, envConfig, estimateCost, host } from "./control.js";

// A fake desk: replies with `config` or throws while `down`; records every heartbeat body.
let config: AgentConfig, down: boolean, sent: any[];
const desk = { agentHeartbeat: async (b: any) => { sent.push(b); if (down) throw new Error("desk unreachable"); return { config }; } };
const realNow = Date.now;
let clock: number;

beforeEach(() => {
  config = { ...DEFAULT_CONFIG };
  down = false;
  sent = [];
  clock = 1_000_000;
  Date.now = () => clock;
  for (const k of ["TICK_SECONDS", "MOVE_PCT", "NEAR_PCT", "MIN_GAP_SECONDS", "POLL_SECONDS", "AGENT_HOST"]) delete process.env[k];
});
afterEach(() => { Date.now = realNow; });

test("applies paused, dryRun and thresholds from the heartbeat reply", async () => {
  const c = createControl(desk, false);
  expect(c.cfg).toMatchObject({ paused: false, tickSeconds: 1800, movePct: 0.35 });
  config = { ...config, paused: true, dryRun: true, tickSeconds: 600, movePct: 1.5, nearPct: 0.5, minGapSeconds: 90, pollSeconds: 20 };
  await c.beat({}, true);
  expect(c.cfg).toMatchObject({ paused: true, dryRun: true, tickSeconds: 600, movePct: 1.5, nearPct: 0.5, minGapSeconds: 90, pollSeconds: 20 });
  expect(c.dry()).toBe(true);
});

test("DRY_RUN in the env forces dry even when the desk says live", async () => {
  const c = createControl(desk, true);
  await c.beat({}, true);
  expect(c.cfg.dryRun).toBe(false);
  expect(c.dry()).toBe(true);
});

test("env values are the starting point until the desk answers", () => {
  process.env.MOVE_PCT = "0.8";
  process.env.TICK_SECONDS = "900";
  expect(envConfig()).toMatchObject({ movePct: 0.8, tickSeconds: 900, nearPct: 0.15, pollSeconds: 30 });
});

test("tickNowAt triggers one manual wake; a stale click from before startup does not", async () => {
  config = { ...config, tickNowAt: "2026-12-02T10:00:00.000Z" }; // clicked while the agent was down
  const c = createControl(desk, false);
  await c.beat({}, true);
  expect(c.manualWake()).toBe(false);
  config = { ...config, tickNowAt: "2026-12-02T11:00:00.000Z" };
  clock += BEAT_MS;
  await c.beat();
  expect(c.manualWake()).toBe(true);
  expect(c.manualWake()).toBe(false); // consumed
  clock += BEAT_MS;
  await c.beat(); // same value again: still consumed
  expect(c.manualWake()).toBe(false);
  config = { ...config, tickNowAt: "2026-12-02T11:05:00.000Z" };
  clock += BEAT_MS;
  await c.beat();
  expect(c.manualWake()).toBe(true);
});

test("desk unreachable: keeps the last config, never throws, and resends the tick report later", async () => {
  const c = createControl(desk, false);
  config = { ...config, paused: true, movePct: 2 };
  await c.beat({}, true);
  down = true;
  config = { ...config, paused: false, movePct: 0.1 }; // would apply if the desk were reachable
  await c.beat({ wake: "scheduled", decision: "held" }, true);
  expect(c.cfg).toMatchObject({ paused: true, movePct: 2 });
  down = false;
  clock += BEAT_MS;
  await c.beat();
  expect(sent.at(-1)).toMatchObject({ wake: "scheduled", decision: "held" }); // pending report went out
  expect(c.cfg).toMatchObject({ paused: false, movePct: 0.1 });
  clock += BEAT_MS;
  await c.beat();
  expect(sent.at(-1).wake).toBeUndefined(); // and only once
});

test("heartbeats are throttled to one per BEAT_MS unless forced", async () => {
  const c = createControl(desk, false);
  await c.beat();
  await c.beat();
  clock += BEAT_MS - 1;
  await c.beat();
  expect(sent).toHaveLength(1);
  clock += 1;
  await c.beat();
  await c.beat({}, true);
  expect(sent).toHaveLength(3);
});

test("heartbeat carries host (AGENT_HOST wins) and version", async () => {
  process.env.AGENT_HOST = "fly-1";
  expect(host()).toBe("fly-1");
  await createControl(desk, false).beat({}, true);
  expect(sent[0]).toMatchObject({ host: "fly-1", version: expect.any(String) });
  delete process.env.AGENT_HOST;
  expect(host()).toBeTruthy();
});

test("cost estimate: $4/M in, $20/M out, $0.20/M cache read, $5/M cache write, $0.01 per search", () => {
  expect(estimateCost({ in: 1e6, out: 0, cacheRead: 0 }, 0)).toBeCloseTo(4);
  expect(estimateCost({ in: 0, out: 1e6, cacheRead: 0 }, 0)).toBeCloseTo(20);
  expect(estimateCost({ in: 0, out: 0, cacheRead: 1e6 }, 0)).toBeCloseTo(0.2);
  expect(estimateCost({ in: 0, out: 0, cacheRead: 0, cacheWrite: 1e6 }, 0)).toBeCloseTo(5);
  expect(estimateCost({ in: 1e6, out: 1e6, cacheRead: 1e6, cacheWrite: 1e6 }, 10)).toBeCloseTo(29.3);
  expect(estimateCost({ in: 12_000, out: 3_000, cacheRead: 40_000 }, 2)).toBeCloseTo(0.048 + 0.06 + 0.008 + 0.02);
});
