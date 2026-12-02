import { expect, test } from "bun:test";
import { ago, health, todayCost } from "./agent-lib";
import { DEFAULT_CONFIG, type AgentView } from "../../backend/src/schema";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const tick = (at: string, costUsd?: number) => ({ at, host: "h", wake: "scheduled", costUsd });

test("ago", () => {
  expect(ago(undefined, NOW)).toBe("-");
  expect(ago("2026-12-02T11:59:30Z", NOW)).toBe("30s");
  expect(ago("2026-12-02T11:55:00Z", NOW)).toBe("5m");
  expect(ago("2026-12-02T09:57:00Z", NOW)).toBe("2h 3m");
});

test("today's cost counts only the current UTC day", () => {
  const ticks = [tick("2026-12-02T11:30:00Z", 0.5), tick("2026-12-02T00:00:01Z", 0.25), tick("2026-12-01T23:59:59Z", 9), tick("2026-12-02T01:00:00Z")];
  expect(todayCost(ticks, NOW)).toEqual({ usd: 0.75, partial: false });
  expect(todayCost(Array.from({ length: 50 }, () => tick("2026-12-02T10:00:00Z", 1)), NOW)).toEqual({ usd: 50, partial: true });
});

const view = (o: { paused?: boolean; stale?: boolean; lastTick?: object; noStatus?: boolean } = {}): AgentView => ({
  config: { ...DEFAULT_CONFIG, quietTickSeconds: 7200, paused: o.paused ?? false },
  stale: o.stale ?? false,
  ticks: [],
  status: o.noStatus ? null : ({ receivedAt: "2026-12-02T11:59:00Z", at: "2026-12-02T11:59:00Z", host: "h", version: "1", lastTick: o.lastTick } as any),
});

test("health: never / stale / live / degraded", () => {
  const ok = { at: "2026-12-02T11:40:00Z", host: "h", wake: "scheduled", stopReason: "end_turn" };
  expect(health(view({ noStatus: true }), NOW).state).toBe("never");
  expect(health(view({ stale: true, lastTick: ok }), NOW).state).toBe("stale");
  expect(health(view({ lastTick: ok }), NOW).state).toBe("live");
  expect(health(view(), NOW).state).toBe("live"); // just started, no tick yet
  expect(health(view({ lastTick: { ...ok, stopReason: "error: Error: boom" } }), NOW)).toMatchObject({ state: "degraded", why: expect.stringContaining("boom") });
  const old = { ...ok, at: "2026-12-02T04:00:00Z" }; // 8h > 3 x the quiet tick (7200s = 6h)
  expect(health(view({ lastTick: { ...ok, at: "2026-12-02T07:00:00Z" } }), NOW).state).toBe("live"); // 5h of quiet is normal
  expect(health(view({ lastTick: old }), NOW).state).toBe("degraded");
  expect(health(view({ lastTick: old, paused: true }), NOW).state).toBe("live"); // paused is not degraded
});
