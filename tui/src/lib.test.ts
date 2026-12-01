import { expect, test } from "bun:test";
import { emptyTicket, preview, stopError, windowed } from "./lib";

const t = (o: object) => ({ ...emptyTicket(), ...o });

test("incomplete ticket is not an error, just not ready", () => {
  const p = preview(t({ quantity: "1" }), 7000);
  expect(p.body).toBeUndefined();
  expect(p.error).toBe("");
});

test("long preview: notional, risk, reward, R", () => {
  const p = preview(t({ quantity: "2", entry: "6990", stop: "6900", tp: "7300" }), 7000);
  expect(p).toMatchObject({ ref: 6990, notional: 13980, risk: 180, reward: 620, error: "" });
  expect(p.body).toEqual({ asset: "xyz:SP500", side: "long", quantity: 2, entryPrice: 6990, stop: 6900, takeProfit: 7300 });
});

test("a ticket without an entry price is not sendable: opening orders are limits", () => {
  const p = preview(t({ quantity: "2", stop: "6900", tp: "7300" }), 7000);
  expect(p.body).toBeUndefined();
  expect(p.error).toContain("Entry limit price required");
});

test("limit entry is the reference price and goes in the body", () => {
  const p = preview(t({ side: "short", quantity: "1", entry: "7400", stop: "7500", tp: "6900", note: " fade " }), 7000);
  expect(p.ref).toBe(7400);
  expect(p.body).toMatchObject({ side: "short", entryPrice: 7400, note: "fade" });
});

test("wrong-side stop/TP and bad decimals are rejected like the server", () => {
  expect(preview(t({ side: "short", quantity: "1", stop: "6900", tp: "6800" }), 7000).error).toContain("Short needs");
  expect(preview(t({ quantity: "1", stop: "7100", tp: "7200" }), 7000).error).toContain("Long needs");
  expect(preview(t({ quantity: "1.0001", stop: "6900", tp: "7200" }), 7000).error).toContain("at most 3 decimals");
  expect(preview(t({ label: "NASDAQ", quantity: "1.0001", entry: "26900", stop: "26000", tp: "28000" }), 27000).error).toBe("");
});

test("stop side check", () => {
  expect(stopError({ positionSide: "long" }, 6900, 7000)).toBeNull();
  expect(stopError({ positionSide: "long" }, 7100, 7000)).toContain("below");
  expect(stopError({ positionSide: "short" }, 6900, 7000)).toContain("above");
  expect(stopError({ positionSide: "short" }, NaN, 7000)).toBe("Enter a stop price");
});

test("windowed keeps the selection in view", () => {
  const l = [0, 1, 2, 3, 4, 5, 6, 7];
  expect(windowed(l, 0, 3).rows).toEqual([0, 1, 2]);
  expect(windowed(l, 4, 3).rows).toEqual([3, 4, 5]);
  expect(windowed(l, 7, 3).rows).toEqual([5, 6, 7]);
  expect(windowed([], 0, 3).rows).toEqual([]);
});
