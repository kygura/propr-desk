import { expect, test } from "bun:test";
import { detectStopouts } from "./entries";

const p = (asset: string, side: "long" | "short", pnl: string, qty = "1") => ({ asset, positionSide: side, unrealizedPnl: pnl, quantity: qty });

test("a position that vanished at a loss is a stop-out; at a profit, still open, or flat is not", () => {
  expect(detectStopouts([p("xyz:SP500", "long", "-40")], [])).toEqual(["xyz:SP500"]);
  expect(detectStopouts([p("xyz:SP500", "long", "55")], [])).toEqual([]); // a take-profit
  expect(detectStopouts([p("xyz:SP500", "long", "-40")], [p("xyz:SP500", "long", "-30")])).toEqual([]); // still open
  expect(detectStopouts([p("xyz:SP500", "long", "-40")], [p("xyz:SP500", "short", "5")])).toEqual(["xyz:SP500"]); // the other side does not count
  expect(detectStopouts([p("xyz:CL", "short", "-5", "0")], [])).toEqual([]);
  expect(detectStopouts([p("xyz:GOLD", "long", "-1"), p("xyz:GOLD", "short", "-2")], [])).toEqual(["xyz:GOLD"]); // once per asset
});
