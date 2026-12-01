import { expect, test } from "bun:test";
import type { Order } from "./api";
import { direction, groupOrders, isStopLeg } from "./orders";

const o = (p: Partial<Order> & { orderId: string }): Order =>
  ({ type: "limit", side: "buy", positionSide: "long", status: "open", asset: "xyz:SP500", quantity: "1", ...p });

test("reduce-only legs belong to the opposite of their side", () => {
  expect(direction(o({ orderId: "a", type: "stop_market", side: "buy", positionSide: "long", reduceOnly: true }))).toBe("short");
  expect(direction(o({ orderId: "a", type: "stop_market", side: "sell", positionSide: "short", reduceOnly: true }))).toBe("long");
  expect(direction(o({ orderId: "a", side: "sell", positionSide: "short", reduceOnly: false }))).toBe("short");
});

test("without reduceOnly: entries use positionSide, stops need their bracket's entry", () => {
  const stop = o({ orderId: "s", type: "stop_market", side: "buy", positionSide: "long" });
  expect(direction(o({ orderId: "e", positionSide: "short" }))).toBe("short");
  expect(direction(stop)).toBeUndefined();
  expect(direction(stop, o({ orderId: "e", positionSide: "short" }))).toBe("short");
});

test("a live position's protection stays apart from a new bracket", () => {
  const cards = groupOrders([
    o({ orderId: "p-stop", type: "stop_market", side: "sell", reduceOnly: true, price: undefined, triggerPrice: "7000" }),
    o({ orderId: "p-tp", type: "take_profit_market", side: "sell", reduceOnly: true, triggerPrice: "7600" }),
    o({ orderId: "b-tp", type: "take_profit_market", side: "sell", reduceOnly: true, triggerPrice: "7500", orderGroupId: "G1" }),
    o({ orderId: "b-lim", price: "7400", orderGroupId: "G1" }),
    o({ orderId: "b-stop", type: "stop_market", side: "sell", reduceOnly: true, triggerPrice: "7300", orderGroupId: "G1" }),
  ]);
  expect(cards.length).toBe(2);
  const bracket = cards.find((c) => c.key === "g|G1")!;
  expect(bracket.orders.map((x) => x.orderId)).toEqual(["b-lim", "b-stop", "b-tp"]);
  expect(bracket.entry?.price).toBe("7400");
  expect(bracket.direction).toBe("long");
  const prot = cards.find((c) => c.key !== "g|G1")!;
  expect(prot.entry).toBeUndefined();
  expect(prot.orders.map((x) => x.orderId)).toEqual(["p-stop", "p-tp"]);
});

test("ungrouped legs of unknown direction get their own card; ties sort by price then id", () => {
  const cards = groupOrders([
    o({ orderId: "x", type: "stop_market", triggerPrice: "1" }),
    o({ orderId: "b", type: "stop_market", reduceOnly: true, side: "sell", triggerPrice: "5" }),
    o({ orderId: "a", type: "stop_market", reduceOnly: true, side: "sell", triggerPrice: "5" }),
    o({ orderId: "c", type: "stop_market", reduceOnly: true, side: "sell", triggerPrice: "4" }),
  ]);
  expect(cards.length).toBe(2);
  expect(cards[0]!.direction).toBeUndefined();
  expect(cards[1]!.orders.map((x) => x.orderId)).toEqual(["c", "a", "b"]);
});

test("every stop-type leg asks before cancelling; entries and take-profits do not", () => {
  for (const type of ["stop_market", "stop_limit", "trailing_stop", "trailing_stop_market"]) expect(isStopLeg({ type })).toBe(true);
  for (const type of ["limit", "market", "take_profit_market", "take_profit_limit"]) expect(isStopLeg({ type })).toBe(false);
});
