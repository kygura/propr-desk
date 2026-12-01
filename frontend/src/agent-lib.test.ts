import { expect, test } from "bun:test";
import { ago, todayCost } from "./agent-lib";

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
