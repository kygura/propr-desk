import { beforeEach, expect, test } from "bun:test";
import { setStore, watchdogCheck, type Push } from "../src/agent";
import { STALE_MS } from "../src/schema";

let docs: Map<string, unknown>;
let sent: { title: string; priority: number }[];
const push: Push = async (title, _b, priority) => { sent.push({ title, priority }); };
const beat = (at: number) => docs.set("agent/live.json", { receivedAt: new Date(at).toISOString(), at: new Date(at).toISOString(), host: "h", version: "1" });

beforeEach(() => {
  docs = new Map(); sent = [];
  setStore({ read: async (n) => docs.get(n) ?? null, write: async (n, d) => { docs.set(n, JSON.parse(JSON.stringify(d))); } });
});

test("alerts once when the agent goes stale and once when it returns", async () => {
  const t0 = Date.parse("2026-12-01T14:00:00Z");
  beat(t0);
  expect(await watchdogCheck(push, t0 + 60_000)).toEqual({ stale: false, alerted: false });
  expect((await watchdogCheck(push, t0 + STALE_MS + 1)).alerted).toBe(true);
  expect((await watchdogCheck(push, t0 + STALE_MS + 300_000)).alerted).toBe(false); // still down: no repeat
  beat(t0 + STALE_MS + 400_000);
  expect((await watchdogCheck(push, t0 + STALE_MS + 410_000)).alerted).toBe(true);
  expect(sent).toEqual([{ title: "Propr agent is DOWN", priority: 5 }, { title: "Propr agent is back", priority: 3 }]);
});

test("a failed push leaves the state unchanged so the next run retries", async () => {
  const t0 = Date.parse("2026-12-01T14:00:00Z");
  beat(t0);
  await expect(watchdogCheck(async () => { throw new Error("ntfy 500"); }, t0 + STALE_MS + 1)).rejects.toThrow("ntfy 500");
  expect((await watchdogCheck(push, t0 + STALE_MS + 2)).alerted).toBe(true);
});

test("the route refuses a missing or wrong token", async () => {
  process.env.WATCHDOG_TOKEN = "x".repeat(32);
  const { app } = await import("../src/app");
  const r = await app.request("/api/watchdog", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer nope" }, body: "{}" });
  expect(r.status).toBe(401);
});

import { liveChanged, LIVE_REFRESH_MS } from "../src/agent";
import { test as t2, expect as e2 } from "bun:test";
t2("live.json is rewritten only on change or after the refresh window", () => {
  const base = { receivedAt: "2026-12-01T12:00:00.000Z", at: "x", host: "h", version: "1", budget: { spentUsd: 1 } };
  const t0 = Date.parse(base.receivedAt);
  e2(liveChanged(null, base, t0)).toBe(true);
  e2(liveChanged(base, { ...base, receivedAt: "2026-12-01T12:00:30.000Z", at: "y" }, t0 + 30_000)).toBe(false);
  e2(liveChanged(base, { ...base, budget: { spentUsd: 2 } }, t0 + 30_000)).toBe(true);
  e2(liveChanged(base, { ...base, host: "other" }, t0 + 30_000)).toBe(true);
  e2(liveChanged(base, base, t0 + LIVE_REFRESH_MS)).toBe(true);
});
