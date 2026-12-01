import type { Order } from "./api";

export type Dir = "long" | "short";

/**
 * Position direction an order belongs to. The exchange reports reduce-only legs with the order's own side
 * (a buy stop closing a short says "long"), so those flip. When `reduceOnly` is absent an entry type is
 * trusted as reported, while a stop/TP is only known through `entry` (its bracket's entry order).
 */
export function direction(o: Order, entry?: Order): Dir | undefined {
  if (o.reduceOnly === true) return o.side === "buy" ? "short" : "long";
  const isEntry = o.type === "limit" || o.type === "market";
  if (o.reduceOnly === false || isEntry) return o.positionSide === "short" ? "short" : o.positionSide === "long" ? "long" : undefined;
  return entry ? direction(entry) : undefined;
}

/** Stops (stop_market, stop_limit, trailing_stop...) are a position's protection: cancelling one needs a confirm. Take-profits and entries are not. */
export const isStopLeg = (o: Pick<Order, "type">) => /stop|trailing/.test(o.type);

const RANK: Record<string, number> = { market: 0, limit: 0, stop_market: 1, take_profit_market: 2 };
const priceOf = (o: Order) => Number(o.price ?? o.triggerPrice ?? NaN);

/** Entry first, then stop, then TP; ties by price, then orderId, so a card never reshuffles between refreshes. */
export function sortLegs(a: Order, b: Order): number {
  const pa = priceOf(a), pb = priceOf(b);
  return (RANK[a.type] ?? 3) - (RANK[b.type] ?? 3) || (Number.isNaN(pa) || Number.isNaN(pb) ? 0 : pa - pb) || (a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0);
}

export interface OrderCard { key: string; direction?: Dir; entry?: Order; orders: Order[] }

/**
 * One card per bracket (shared `orderGroupId`). Orders with no group fall back to asset + direction, which
 * keeps a live position's protective stop/TP apart from any new bracket. An ungrouped leg whose direction
 * can't be derived gets a card of its own.
 */
export function groupOrders(orders: Order[]): OrderCard[] {
  const by = new Map<string, Order[]>();
  const add = (k: string, o: Order) => by.set(k, [...(by.get(k) ?? []), o]);
  for (const o of orders) {
    if (o.orderGroupId) add(`g|${o.orderGroupId}`, o);
    else { const d = direction(o); add(d ? `d|${o.asset}|${d}` : `o|${o.orderId}`, o); }
  }
  return [...by].map(([key, g]) => {
    const orders = g.sort(sortLegs);
    const entry = orders.find((o) => o.type === "limit" || o.type === "market");
    const dir = key.startsWith("g|") ? orders.map((o) => direction(o, entry)).find((d) => d) : direction(orders[0]!);
    return { key, direction: dir, entry, orders };
  });
}
