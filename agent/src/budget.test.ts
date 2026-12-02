import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetMode, callCost, createLedger } from "./budget";

const M = 1e6;
test("cost math per model: input, output, cache read, cache write", () => {
  const u = { input_tokens: M, output_tokens: M, cache_read_input_tokens: M, cache_creation_input_tokens: M };
  expect(callCost("claude-opus-5-5", u)).toBeCloseTo(4 + 20 + 0.2 + 5);
  expect(callCost("claude-sonnet-5-5", u)).toBeCloseTo(2 + 10 + 0.1 + 2.5);
  expect(callCost("claude-haiku-5-5", { ...u, input_tokens: 1000, cache_read_input_tokens: 1000, cache_creation_input_tokens: 1000, output_tokens: 1000 })).toBeCloseTo((0.1 + 0.5 + 0.01 + 0.125) * 1000 / M);
});

test("Haiku 5.5 is priced at the long-prompt rate above 100K prompt tokens", () => {
  expect(callCost("claude-haiku-5-5", { input_tokens: 100_000, output_tokens: 0 })).toBeCloseTo(0.01);
  expect(callCost("claude-haiku-5-5", { input_tokens: 100_001, output_tokens: 0 })).toBeCloseTo(0.05, 3);
});

test("a web search costs $0.01 on top of the tokens, and missing usage fields count as zero", () => {
  expect(callCost("claude-haiku-5-5", { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 2 } })).toBeCloseTo(0.02);
  expect(callCost("claude-opus-5-5", { input_tokens: 12_000, output_tokens: 3_000, cache_read_input_tokens: null, cache_creation_input_tokens: null })).toBeCloseTo(0.048 + 0.06);
});

test("budget thresholds: ok below 80%, restricted from 80%, exhausted from 100%", () => {
  expect(budgetMode(7.99, 10)).toBe("ok");
  expect(budgetMode(8, 10)).toBe("restricted");
  expect(budgetMode(9.99, 10)).toBe("restricted");
  expect(budgetMode(10, 10)).toBe("exhausted");
  expect(budgetMode(0, 10)).toBe("ok");
});

const file = () => join(mkdtempSync(join(tmpdir(), "ledger-")), "spend.json");

test("the ledger adds up spend, counts screens and moves through the modes", () => {
  const l = createLedger(file(), () => Date.UTC(2026, 11, 2, 10));
  l.add(0.0003, "screen"); l.add(5);
  expect(l.mode(10)).toBe("ok");
  l.add(3);
  expect(l.mode(10)).toBe("restricted");
  l.add(2);
  expect(l.mode(10)).toBe("exhausted");
  expect(l.info(10)).toMatchObject({ day: "2026-12-02", spentUsd: 10.0003, capUsd: 10, mode: "exhausted", screens: 1, escalations: 0 });
  l.escalated();
  expect(l.info(10).escalations).toBe(1);
});

test("a new UTC day resets the spend (and the exhausted state) but keeps the escalation and news memory", () => {
  let now = Date.UTC(2026, 11, 2, 23, 59);
  const l = createLedger(file(), () => now);
  l.add(12); l.escalated(); l.setNews("Fed speaks 14:00");
  expect(l.mode(10)).toBe("exhausted");
  now = Date.UTC(2026, 11, 3, 0, 1);
  expect(l.mode(10)).toBe("ok");
  expect(l.info(10)).toMatchObject({ day: "2026-12-03", spentUsd: 0, screens: 0, escalations: 0 });
  expect(l.state.lastEscalationAt).toBe(Date.UTC(2026, 11, 2, 23, 59));
  expect(l.state.news?.text).toBe("Fed speaks 14:00");
});

test("spend survives a restart, also across a day change; a corrupt file starts empty", () => {
  const f = file();
  const t = Date.UTC(2026, 11, 2, 10);
  createLedger(f, () => t).add(4.5);
  expect(createLedger(f, () => t + 3_600_000).state.usd).toBe(4.5);
  expect(createLedger(f, () => t + 24 * 3_600_000).state.usd).toBe(0);
  require("node:fs").writeFileSync(f, "{not json");
  expect(createLedger(f, () => t).state.usd).toBe(0);
});

test("a narrative flip is stored with the digest, survives a restart and a day change, and clears once consumed", () => {
  const f = file();
  let now = Date.UTC(2026, 11, 2, 23, 0);
  const l = createLedger(f, () => now);
  l.setNews("NARRATIVE: gold - real yields up - flipped vs previous", "narrative flip: gold");
  expect(l.state.pendingFlip).toBe("narrative flip: gold");
  now = Date.UTC(2026, 11, 3, 1, 0);
  expect(createLedger(f, () => now).state.pendingFlip).toBe("narrative flip: gold");
  l.setNews("a quieter digest"); // no flip in this one: the pending one is not overwritten
  expect(l.state.pendingFlip).toBe("narrative flip: gold");
  l.clearFlip();
  expect(l.state.pendingFlip).toBeNull();
  expect(createLedger(f, () => now).state.pendingFlip).toBeNull();
});

test("an unreadable spend file FAILS CLOSED: moved aside, budget exhausted until the next UTC midnight (also after a restart), and only a user tick recovers", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  const f = join(dir, "spend.json");
  require("node:fs").writeFileSync(f, "{ half a file");
  let now = Date.UTC(2026, 11, 2, 22, 0);
  const quiet = console.error; console.error = () => {};
  let l: ReturnType<typeof createLedger>;
  try { l = createLedger(f, () => now); } finally { console.error = quiet; }
  expect(require("node:fs").readdirSync(dir).some((n: string) => n.startsWith("spend.json.corrupt-"))).toBe(true);
  expect(l.mode(10)).toBe("exhausted");
  expect(l.info(10).mode).toBe("exhausted");
  expect(l.state.usd).toBe(0); // the spend is unknown, not zero: it is the mode that fails closed
  now += 60_000;
  expect(createLedger(f, () => now).mode(10)).toBe("exhausted"); // a restart does not reopen it
  now = Date.UTC(2026, 11, 3, 0, 1);
  expect(createLedger(f, () => now).mode(10)).toBe("ok"); // the next UTC day does
  now = Date.UTC(2026, 11, 2, 23, 0);
  const again = createLedger(f, () => now);
  expect(again.mode(10)).toBe("exhausted");
  again.recover(); // a user's tick
  expect(again.mode(10)).toBe("ok");
  expect(createLedger(f, () => now).mode(10)).toBe("ok");
});

test("a file with the wrong shape is corrupt too; a missing file is just a new day", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  const f = join(dir, "spend.json");
  require("node:fs").writeFileSync(f, JSON.stringify({ hello: "world" }));
  const quiet = console.error; console.error = () => {};
  try { expect(createLedger(f, () => Date.UTC(2026, 11, 2, 10)).mode(10)).toBe("exhausted"); } finally { console.error = quiet; }
  expect(createLedger(join(dir, "none.json"), () => Date.UTC(2026, 11, 2, 10)).mode(10)).toBe("ok");
});

test("entry slots are taken and given back atomically; the day's count resets at midnight", () => {
  let now = Date.UTC(2026, 11, 2, 23, 59);
  const l = createLedger(null, () => now);
  expect([l.reserveEntry(2), l.reserveEntry(2), l.reserveEntry(2)]).toEqual([true, true, false]);
  l.releaseEntry();
  expect(l.reserveEntry(2)).toBe(true);
  l.releaseEntry(); l.releaseEntry(); l.releaseEntry(); // never below zero
  expect(l.state.entriesToday).toBe(0);
  l.reserveEntry(2);
  now = Date.UTC(2026, 11, 3, 0, 1);
  expect(l.state.entriesToday).toBe(0);
});

test("entry rungs are kept across a restart and the day roll, and pruned to the orders still resting", () => {
  const file = join(mkdtempSync(join(tmpdir(), "rungs-")), "spend.json");
  let t = Date.UTC(2026, 11, 2, 23, 0);
  const a = createLedger(file, () => t);
  a.recordRungs(["e1", "e2", "e3"], 4);
  a.recordRungs([], 2);
  expect(a.rungOf("e2")).toBe(4);
  expect(a.rungOf("gone")).toBeNull();
  const b = createLedger(file, () => t); // a restart
  expect(b.rungOf("e1")).toBe(4);
  t += 2 * 3_600_000; // the next UTC day
  expect(b.rungOf("e3")).toBe(4);
  b.pruneRungs(["e2", "other"]);
  expect(b.rungOf("e1")).toBeNull();
  expect(b.rungOf("e2")).toBe(4);
  expect(createLedger(file, () => t).state.rungs).toEqual({ e2: 4 });
});
