import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "../../client/src/index.js";
import { DEFAULT_CONFIG, heartbeatSchema, TEXT_MAX } from "../../backend/src/schema.js";
import { BEAT_MS, clipHeartbeat, createControl, envConfig, host } from "./control.js";

// A fake desk: replies with `config` or throws while `down`; records every heartbeat body.
let config: AgentConfig, down: boolean, conflict: boolean, sent: any[], lines: string[];
let inflight: number, maxInflight: number, delay: (n: number) => number; // delay(callNumber) ms before the desk answers
const desk = {
  agentHeartbeat: async (b: any) => {
    sent.push(b);
    inflight++; maxInflight = Math.max(maxInflight, inflight);
    try {
      const ms = delay(sent.length);
      if (ms) await new Promise((r) => setTimeout(r, ms));
      if (down) throw new Error("desk unreachable");
      return { config, conflict };
    } finally { inflight--; }
  },
};
const dir = () => mkdtempSync(join(tmpdir(), "ctl-test-"));
const opts = (o: object = {}) => ({ journal: (l: string) => void lines.push(l), startTries: 3, retryMs: 1, ...o });
const realNow = Date.now;
let clock: number;

beforeEach(() => {
  config = { ...DEFAULT_CONFIG };
  down = false;
  conflict = false;
  sent = [];
  lines = [];
  inflight = maxInflight = 0;
  delay = () => 0;
  clock = 1_000_000;
  Date.now = () => clock;
  for (const k of ["TICK_SECONDS", "MOVE_PCT", "NEAR_PCT", "MIN_GAP_SECONDS", "POLL_SECONDS", "AGENT_HOST"]) delete process.env[k];
});
afterEach(() => { Date.now = realNow; });

test("applies paused, dryRun and thresholds from the heartbeat reply", async () => {
  const c = createControl(desk, false, opts());
  expect(c.cfg).toMatchObject({ paused: false, tickSeconds: 1800, movePct: 0.7 });
  config = { ...config, paused: true, dryRun: true, tickSeconds: 600, movePct: 1.5, nearPct: 0.5, minGapSeconds: 90, pollSeconds: 20 };
  await c.beat({}, true);
  expect(c.cfg).toMatchObject({ paused: true, dryRun: true, tickSeconds: 600, movePct: 1.5, nearPct: 0.5, minGapSeconds: 90, pollSeconds: 20 });
  expect(c.dry()).toBe(true);
});

test("DRY_RUN in the env forces dry even when the desk says live", async () => {
  const c = createControl(desk, true, opts());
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
  const c = createControl(desk, false, opts());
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
  const c = createControl(desk, false, opts());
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
  const c = createControl(desk, false, opts());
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
  await createControl(desk, false, opts()).beat({}, true);
  expect(sent[0]).toMatchObject({ host: "fly-1", version: expect.any(String) });
  delete process.env.AGENT_HOST;
  expect(host()).toBeTruthy();
});

test("start: the desk answers on a later try", async () => {
  down = true;
  const c = createControl(desk, false, opts({ startTries: 4 }));
  setTimeout(() => { down = false; }, 0);
  expect(await c.start()).toBe("desk");
  expect(sent.length).toBeGreaterThanOrEqual(1);
  expect(c.paused).toBe(false);
});

test("start: desk down and no saved config means paused, and a later desk answer takes over", async () => {
  down = true;
  const c = createControl(desk, false, opts({ stateFile: join(dir(), "agent-config.json") }));
  expect(await c.start()).toBe("paused");
  expect(sent).toHaveLength(3); // retried before giving up
  expect(c.paused).toBe(true);
  expect(lines.join("\n")).toContain("PAUSED");
  down = false;
  await c.beat({}, true);
  expect(c.paused).toBe(false); // the desk's config rules once it is reachable
});

test("start: desk down with a saved config uses it (including its settings)", async () => {
  const file = join(dir(), "agent-config.json");
  writeFileSync(file, JSON.stringify({ ...DEFAULT_CONFIG, paused: false, dryRun: true, movePct: 1.2 }));
  down = true;
  const c = createControl(desk, false, opts({ stateFile: file }));
  expect(await c.start()).toBe("saved");
  expect(c.cfg).toMatchObject({ paused: false, dryRun: true, movePct: 1.2 });
  expect(c.dry()).toBe(true);
});

test("start: an invalid or unparsable saved config is ignored (paused)", async () => {
  down = true;
  for (const bad of [JSON.stringify({ ...DEFAULT_CONFIG, tickSeconds: 5 }), "{not json", JSON.stringify({ paused: false })]) {
    const file = join(dir(), "agent-config.json");
    writeFileSync(file, bad);
    expect(await createControl(desk, false, opts({ stateFile: file })).start()).toBe("paused");
  }
});

test("every config received from the desk is saved for the next restart", async () => {
  const file = join(dir(), "agent-config.json");
  const c = createControl(desk, false, opts({ stateFile: file }));
  config = { ...config, paused: true, pollSeconds: 60 };
  await c.beat({}, true);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(config);
});

test("a malformed reply from the desk is ignored", async () => {
  const c = createControl(desk, false, opts());
  await c.beat({}, true);
  config = { ...config, tickSeconds: 1, paused: true } as AgentConfig; // out of bounds: not a config we accept
  expect(await c.beat({}, true)).toBe(false);
  expect(c.cfg).toMatchObject({ tickSeconds: 1800, paused: false });
});

test("a conflict reply pauses this agent itself, journals it, and stays paused", async () => {
  const c = createControl(desk, false, opts());
  conflict = true;
  await c.beat({}, true);
  expect(c.paused).toBe(true);
  expect(c.cfg.paused).toBe(false); // the desk config is untouched: this is a local pause
  expect(lines.join("\n")).toContain("another agent host");
  conflict = false;
  await c.beat({}, true);
  expect(c.paused).toBe(true); // sticky until restart
  expect(sent.length).toBe(2); // and it keeps heartbeating
});

test("a tick-now request seen while paused is dropped, not fired on resume", async () => {
  const c = createControl(desk, false, opts());
  await c.beat({}, true);
  config = { ...config, paused: true, tickNowAt: "2026-12-02T11:00:00.000Z" };
  await c.beat({}, true);
  expect(c.manualWake()).toBe(false);
  config = { ...config, paused: false };
  await c.beat({}, true);
  expect(c.manualWake()).toBe(false);
});

test("heartbeats are serialized: never two in flight, replies apply in send order", async () => {
  const c = createControl(desk, false, opts());
  delay = (n) => (n === 1 ? 30 : 0); // the first answer is slow
  const first = c.beat({}, true);
  config = { ...config, movePct: 3 };
  const second = c.beat({ wake: "scheduled" }, true);
  await Promise.all([first, second]);
  expect(maxInflight).toBe(1);
  expect(c.cfg.movePct).toBe(3); // the later reply wins
});

test("a non-forced beat is skipped while one is in flight", async () => {
  const c = createControl(desk, false, opts());
  delay = () => 20;
  const p = c.beat({}, true);
  expect(await c.beat()).toBe(false);
  await p;
  expect(sent).toHaveLength(1);
});

test("offline (--once): no desk calls and the env config applies", async () => {
  const c = createControl(desk, false, opts({ offline: true }));
  expect(await c.start()).toBe("offline");
  expect(await c.beat({}, true)).toBe(false);
  expect(sent).toHaveLength(0);
  expect(c.paused).toBe(false);
});

test("an unwritable journal cannot break the agent", async () => {
  const c = createControl(desk, false, { journal: () => { throw new Error("EROFS"); }, startTries: 1, retryMs: 1 });
  down = true;
  expect(await c.start()).toBe("paused");
});

test("a desk from before the newer settings existed still configures the agent (defaults)", async () => {
  const { targetLeverage: _, newsEveryMinutes: _n, staleSetupHours: _s, maxEntryDistancePct: _d, aggressiveness: _a, dailyBudgetUsd: _b, maxQuietHours: _q, deciderModel: _m, deciderEffort: _e, managerModel: _mm, minConfidence: _mc, catalystHorizonH: _ch, confidenceSize: _cs, riskLadder: _rl, manualEntryRules: _mr, softPersist: _sp, softCooldownMin: _sc, maxEscalationsPerHour: _me, ...old } = { ...DEFAULT_CONFIG, movePct: 1 };
  config = old as AgentConfig;
  const ctl = createControl(desk, false, opts());
  await ctl.start();
  expect(ctl.cfg.movePct).toBe(1);
  expect(ctl.cfg.targetLeverage).toBe(DEFAULT_CONFIG.targetLeverage);
  expect(ctl.cfg).toMatchObject({ aggressiveness: "high", newsEveryMinutes: 180, staleSetupHours: 6, maxEntryDistancePct: 0.6, dailyBudgetUsd: 40, maxQuietHours: 2, deciderModel: "claude-opus-5-5", deciderEffort: "medium", managerModel: "claude-sonnet-5-5", softPersist: 1, softCooldownMin: 30, maxEscalationsPerHour: 20, minRR: 1.5, maxNewEntriesPerDay: 12, minConfidence: 2, catalystHorizonH: 12, confidenceSize: { 3: 100, 4: 100, 5: 100 }, manualEntryRules: "strict", riskLadder: DEFAULT_CONFIG.riskLadder });
  config = { ...DEFAULT_CONFIG, targetLeverage: 12 };
  await ctl.beat({}, true);
  expect(ctl.cfg.targetLeverage).toBe(12);
});

test("every heartbeat carries today's LLM budget, read fresh at send time", async () => {
  let spent = 1;
  const c = createControl(desk, false, opts({ budget: () => ({ day: "2026-12-02", spentUsd: spent, capUsd: 10, mode: "ok" as const, screens: 3, escalations: 1 }) }));
  await c.beat({}, true);
  spent = 8.5;
  await c.beat({ wake: "scheduled" }, true);
  expect(sent.map((b) => b.budget.spentUsd)).toEqual([1, 8.5]);
  expect(sent[1].budget).toMatchObject({ screens: 3, escalations: 1 });
});

test("state-file problems ride on every heartbeat as `degraded`", async () => {
  const { noteIssue, clearIssues } = await import("./atomic.js");
  clearIssues(); // earlier tests in this file corrupt files on purpose
  const c = createControl(desk, false, opts());
  await c.beat({}, true);
  expect(sent[0].degraded).toBeUndefined();
  noteIssue("state file corrupt: spend.json");
  await c.beat({}, true);
  expect(sent[1].degraded).toBe("state file corrupt: spend.json");
  clearIssues();
});

test("a corrupt saved config is moved aside and the agent starts paused, not on invented settings", async () => {
  const { readdirSync } = await import("node:fs");
  const { clearIssues } = await import("./atomic.js");
  const d = dir(), stateFile = join(d, "agent-config.json");
  writeFileSync(stateFile, "{ nope");
  down = true;
  const quiet = console.error; console.error = () => {};
  try {
    const c = createControl(desk, false, opts({ stateFile }));
    expect(await c.start()).toBe("paused");
    expect(c.paused).toBe(true);
  } finally { console.error = quiet; clearIssues(); }
  expect(readdirSync(d).some((n) => n.startsWith("agent-config.json.corrupt-"))).toBe(true);
});

test("an over-long wake reason is clipped to the desk's limit instead of failing the heartbeat", async () => {
  const c = createControl(desk, false, opts());
  const wake = "SP500 7398.45 approaching thesis level 7398 (0.0 ATR) | ".repeat(10);
  expect(wake.length).toBeGreaterThan(TEXT_MAX.wake);
  expect(await c.beat({ at: new Date().toISOString(), wake, decision: "x".repeat(TEXT_MAX.decision + 50), journalTail: `old ${"y".repeat(TEXT_MAX.journalTail)} newest` }, true)).toBe(true);
  const b = sent.at(-1);
  expect(b.wake.length).toBe(TEXT_MAX.wake);
  expect(b.wake.startsWith("SP500 7398.45")).toBe(true);
  expect(b.decision.length).toBe(TEXT_MAX.decision);
  expect(b.journalTail.length).toBe(TEXT_MAX.journalTail);
  expect(b.journalTail.endsWith("newest")).toBe(true);
  expect(heartbeatSchema.safeParse(b).success).toBe(true); // the desk's own schema accepts it
});

test("clipHeartbeat leaves fields within the limits untouched", () => {
  const b = { wake: "scheduled", decision: "hold", stopReason: null, at: "2026-12-02T00:00:00.000Z" };
  expect(clipHeartbeat(b)).toEqual(b);
});

test("a tick report the desk refuses (400) is dropped, so the next beats go through", async () => {
  const strict = {
    agentHeartbeat: async (b: any) => {
      sent.push(b);
      if (b.wake) throw Object.assign(new Error("wake: invalid"), { status: 400 });
      return { config, conflict };
    },
  };
  const c = createControl(strict, false, opts());
  expect(await c.beat({ at: new Date().toISOString(), wake: "scheduled" }, true)).toBe(false);
  clock += BEAT_MS;
  expect(await c.beat()).toBe(true); // light beat: the refused report is not resent
  expect(sent.at(-1).wake).toBeUndefined();
  expect(lines.some((l) => l.includes("desk refused a tick report"))).toBe(true);
});

test("a desk that is down (no status) still gets the tick report resent", async () => {
  const c = createControl(desk, false, opts());
  down = true;
  await c.beat({ at: new Date().toISOString(), wake: "scheduled" }, true);
  down = false;
  clock += BEAT_MS;
  expect(await c.beat()).toBe(true);
  expect(sent.at(-1).wake).toBe("scheduled");
});
