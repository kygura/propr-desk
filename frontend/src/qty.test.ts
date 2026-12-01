import { expect, test } from "bun:test";
import { closeQty, stopOnWrongSide } from "./qty";

test("close-50 rounds down to whole ticks", () => {
  expect(closeQty(2.002, 3, 0.5)).toBe(1.001);
  expect(closeQty(0.001, 3, 0.5)).toBe(0);
  expect(closeQty(1.005, 3, 0.5)).toBe(0.502);
  expect(closeQty(66.435, 3, 0.5)).toBe(33.217);
  expect(closeQty(15.7, 4, 1)).toBe(15.7);
});

test("stop side check mirrors the server", () => {
  expect(stopOnWrongSide("long", 6900, 7000)).toBe(false);
  expect(stopOnWrongSide("long", 7100, 7000)).toBe(true);
  expect(stopOnWrongSide("short", 7100, 7000)).toBe(false);
  expect(stopOnWrongSide("short", 6900, 7000)).toBe(true);
  expect(stopOnWrongSide("short", 6900, undefined)).toBe(false);
});
