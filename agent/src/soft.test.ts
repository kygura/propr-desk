import { expect, test } from "bun:test";
import { capReached, createSoftGate, escalationsLastHour, exemptFromCap } from "./soft";
import type { Trigger } from "./screen";

const MIN = 60_000;
const T0 = 1_000_000_000_000;
const cfg = { softPersist: 3, softCooldownMin: 120 };
const stop = (price: number): Trigger => ({ tier: "soft", kind: "stop", key: `stop:o1:${price}`, reason: `SP500 stop ${price} near` });
const level: Trigger = { tier: "soft", kind: "level", key: "level:xyz:SP500:7005", reason: "SP500 near 7005" };

test("a soft key fires only after softPersist consecutive wakes, and the facts wait in the meantime", () => {
  const g = createSoftGate();
  const a = g.evaluate([stop(6985)], T0, cfg);
  expect(a.fire).toEqual([]);
  expect(a.waiting).toEqual(["SP500 stop 6985 near (1/3 wakes)"]);
  expect(g.evaluate([stop(6985)], T0 + 30 * MIN, cfg).waiting[0]).toContain("2/3");
  expect(g.evaluate([stop(6985)], T0 + 60 * MIN, cfg).fire).toEqual([stop(6985)]);
});

test("a key that disappears for a wake starts over", () => {
  const g = createSoftGate();
  g.evaluate([stop(6985)], T0, cfg);
  g.evaluate([stop(6985)], T0 + MIN, cfg);
  g.evaluate([], T0 + 2 * MIN, cfg); // gone
  expect(g.evaluate([stop(6985)], T0 + 3 * MIN, cfg).fire).toEqual([]);
  expect(g.evaluate([stop(6985)], T0 + 4 * MIN, cfg).fire).toEqual([]);
  expect(g.evaluate([stop(6985)], T0 + 5 * MIN, cfg).fire).toHaveLength(1);
});

test("two distinct soft keys at once fire both immediately", () => {
  const r = createSoftGate().evaluate([stop(6985), level], T0, cfg);
  expect(r.fire.map((t) => t.key)).toEqual([stop(6985).key, level.key]);
});

test("after firing, a key is quiet for softCooldownMin, then fires again", () => {
  const g = createSoftGate();
  for (let i = 0; i < 3; i++) g.evaluate([stop(6985)], T0 + i * 30 * MIN, cfg);
  const fired = T0 + 60 * MIN;
  expect(g.evaluate([stop(6985)], fired + 30 * MIN, cfg).fire).toEqual([]); // still cooling down
  expect(g.evaluate([stop(6985)], fired + 30 * MIN, cfg).waiting[0]).toContain("cooling down");
  expect(g.evaluate([stop(6985)], fired + 119 * MIN, cfg).fire).toEqual([]);
  expect(g.evaluate([stop(6985)], fired + 120 * MIN, cfg).fire).toHaveLength(1);
});

test("a moved stop is a new key: its own count, its own cooldown", () => {
  const g = createSoftGate();
  for (let i = 0; i < 3; i++) g.evaluate([stop(6985)], T0 + i * MIN, cfg);
  expect(g.evaluate([stop(6990)], T0 + 3 * MIN, cfg).fire).toEqual([]); // 1/3 for the new key
  expect(g.evaluate([stop(6990)], T0 + 4 * MIN, cfg).fire).toEqual([]);
  expect(g.evaluate([stop(6990)], T0 + 5 * MIN, cfg).fire).toEqual([stop(6990)]);
});

test("the quiet backstop skips persistence but not the cooldown", () => {
  const g = createSoftGate();
  const quiet: Trigger = { tier: "soft", kind: "quiet", key: "quiet", reason: "quiet for 6h" };
  expect(g.evaluate([quiet], T0, cfg).fire).toHaveLength(1);
  expect(g.evaluate([quiet], T0 + 30 * MIN, cfg).fire).toEqual([]);
});

test("the waiting label says why: wakes so far, cooling down, or held back by the budget / hourly cap", () => {
  const g = createSoftGate();
  expect(g.evaluate([stop(6985)], T0, cfg).waiting[0]).toContain("(1/3 wakes)");
  expect(g.evaluate([stop(6985), level], T0 + MIN, cfg, false).waiting).toEqual([expect.stringContaining("held back: budget or hourly cap"), expect.stringContaining("held back: budget or hourly cap")]);
  g.evaluate([stop(6985), level], T0 + 2 * MIN, cfg); // both fire (two keys)
  expect(g.evaluate([stop(6985), level], T0 + 3 * MIN, cfg).waiting.every((w) => w.includes("cooling down"))).toBe(true);
});

test("allow=false (80% budget, hourly cap, a hard wake) fires nothing and spends no cooldown", () => {
  const g = createSoftGate();
  expect(g.evaluate([stop(6985), level], T0, cfg, false).fire).toEqual([]);
  expect(g.evaluate([stop(6985), level], T0 + MIN, cfg, true).fire).toHaveLength(2); // still ripe, never stamped
});

test("a persistence of 1 fires at once", () => {
  expect(createSoftGate().evaluate([stop(6985)], T0, { softPersist: 1, softCooldownMin: 120 }).fire).toHaveLength(1);
});

test("hourly cap: counts the last hour only, position open / close are exempt", () => {
  const times = [T0 - 61 * MIN, T0 - 50 * MIN, T0 - 30 * MIN, T0 - 5 * MIN];
  expect(escalationsLastHour(times, T0)).toBe(3);
  expect(capReached(times, T0, 4)).toBe(false);
  expect(capReached(times, T0, 3)).toBe(true);
  expect(capReached([], T0, 1)).toBe(false);
  const t = (kind: Trigger["kind"]): Trigger[] => [{ tier: "hard", kind, key: kind, reason: kind }];
  for (const k of ["fill-open-close", "event", "session", "manual"] as const) expect(exemptFromCap(t(k))).toBe(true);
  for (const k of ["fill-change", "flip", "bigmove", "first", "stop", "quiet"] as const) expect(exemptFromCap(t(k))).toBe(false);
  expect(exemptFromCap([...t("flip"), ...t("session")])).toBe(true); // one exempt reason is enough
});
