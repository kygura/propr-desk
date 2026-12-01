import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFingerprintStore, fingerprint, skipReason, type Fingerprint } from "./gate";

const T0 = Date.UTC(2026, 11, 3, 14, 0);
const MIN = 60_000;
const order = (id: string, asset = "xyz:CL", price = "60", status = "open") => ({ orderId: id, asset, type: "limit", side: "buy", positionSide: "long", status, quantity: "1", price, reduceOnly: false });
const state = (o: Partial<{ orders: any[]; positions: any[]; mids: Record<string, number> }> = {}) => ({ orders: [order("o1")], positions: [], mids: { "xyz:CL": 61, "xyz:SP500": 7000 }, ...o });
const fp = (at: number, o: Partial<{ state: ReturnType<typeof state>; newsAt: number | null; thesisText: string; windows: string }> = {}): Fingerprint =>
  fingerprint({ now: at, state: o.state ?? state(), newsAt: o.newsAt ?? 5, thesisText: o.thesisText ?? "thesis", windows: o.windows ?? "indices quiet" });
const o = (wake: string, over: object = {}) => ({ wake, maxIdleMin: 60, atr: { "xyz:CL": 0.4, "xyz:SP500": 10 } as Record<string, number>, movePct: 0.35, ...over });
const prev = fp(T0);

describe("the no-op gate for scheduled ticks", () => {
  test("nothing changed: skipped, with a one-line reason", () => {
    expect(skipReason(prev, fp(T0 + 15 * MIN), o("scheduled"))).toBe("no material change since 14:00Z");
  });
  test("a price move under 0.5 ATR on an asset we hold is not material; 0.5 ATR is; a move on an asset we do not hold is ignored", () => {
    expect(skipReason(prev, fp(T0 + 15 * MIN, { state: state({ mids: { "xyz:CL": 61.19, "xyz:SP500": 7000 } }) }), o("scheduled"))).not.toBeNull(); // 0.19 < 0.2
    expect(skipReason(prev, fp(T0 + 15 * MIN, { state: state({ mids: { "xyz:CL": 61.2, "xyz:SP500": 7000 } }) }), o("scheduled"))).toBeNull(); // 0.5 ATR
    expect(skipReason(prev, fp(T0 + 15 * MIN, { state: state({ mids: { "xyz:CL": 61, "xyz:SP500": 7400 } }) }), o("scheduled"))).not.toBeNull(); // SP500 has no order
  });
  test("without an ATR the percent threshold stands in", () => {
    expect(skipReason(prev, fp(T0 + MIN, { state: state({ mids: { "xyz:CL": 61.3, "xyz:SP500": 7000 } }) }), o("scheduled", { atr: {} }))).toBeNull(); // 0.49%
    expect(skipReason(prev, fp(T0 + MIN, { state: state({ mids: { "xyz:CL": 61.1, "xyz:SP500": 7000 } }) }), o("scheduled", { atr: {} }))).not.toBeNull();
  });
  test("an order or position change, a new digest, a thesis edit or a window boundary each force the LLM", () => {
    const at = T0 + 15 * MIN;
    expect(skipReason(prev, fp(at, { state: state({ orders: [order("o1", "xyz:CL", "60", "partially_filled")] }) }), o("scheduled"))).toBeNull();
    expect(skipReason(prev, fp(at, { state: state({ orders: [order("o1"), order("o2")] }) }), o("scheduled"))).toBeNull();
    expect(skipReason(prev, fp(at, { state: state({ positions: [{ asset: "xyz:CL", positionSide: "long", quantity: "1" }] }) }), o("scheduled"))).toBeNull();
    expect(skipReason(prev, fp(at, { newsAt: 6 }), o("scheduled"))).toBeNull();
    expect(skipReason(prev, fp(at, { thesisText: "thesis edited" }), o("scheduled"))).toBeNull();
    expect(skipReason(prev, fp(at, { windows: "indices active" }), o("scheduled"))).toBeNull();
  });
  test("a real tick is forced after maxIdleMin, and with no previous evaluation", () => {
    expect(skipReason(prev, fp(T0 + 59 * MIN), o("scheduled"))).not.toBeNull();
    expect(skipReason(prev, fp(T0 + 60 * MIN), o("scheduled"))).toBeNull();
    expect(skipReason(prev, fp(T0 + 30 * MIN), o("scheduled", { maxIdleMin: 30 }))).toBeNull(); // the tunable bound
    expect(skipReason(null, fp(T0), o("scheduled"))).toBeNull();
  });
  test("only a plain scheduled wake is gated: moves, sessions, manual, fills always run", () => {
    for (const w of ["manual", "WTI +0.42% (1.3 ATR) in 20m", "session T-90: US cash open", "position opened: xyz:CL long - -> 1"]) expect(skipReason(prev, fp(T0 + MIN), o(w))).toBeNull();
  });
});

describe("startup", () => {
  test("a restart within 20 minutes with the same orders and positions skips the LLM, even if prices moved", () => {
    expect(skipReason(prev, fp(T0 + 19 * MIN, { state: state({ mids: { "xyz:CL": 64, "xyz:SP500": 7000 } }) }), o("startup"))).toBe("restart: state unchanged since 14:00Z");
  });
  test("an older evaluation, or changed orders or positions, runs the startup tick", () => {
    expect(skipReason(prev, fp(T0 + 20 * MIN), o("startup"))).toBeNull();
    expect(skipReason(prev, fp(T0 + 5 * MIN, { state: state({ orders: [] }) }), o("startup"))).toBeNull();
    expect(skipReason(null, fp(T0), o("startup"))).toBeNull();
  });
});

test("the last evaluation survives a restart through its file", () => {
  const file = join(mkdtempSync(join(tmpdir(), "gate-")), "last-eval.json");
  createFingerprintStore(file).set(prev);
  expect(createFingerprintStore(file).get()).toEqual(prev);
  expect(createFingerprintStore(null).get()).toBeNull();
});
