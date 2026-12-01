import { z } from "zod";
import { DECIMALS } from "./propr.js";

export const asset = z.enum(["xyz:SP500", "xyz:XYZ100"]);
const side = z.enum(["long", "short"]);
const px = z.number().positive();
const note = z.string().max(500).optional();
// Ids go straight into URL paths, so only allow URN-ish characters (and no leading dot).
const id = z.string().regex(/^[A-Za-z0-9:_-][A-Za-z0-9:_.-]{0,100}$/);
// Client-chosen ULID that makes a retried request idempotent upstream.
const clientId = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/).optional();
const position = { positionId: id, asset, positionSide: side, quantity: px, note, clientId };

export const bracketSchema = z.object({
  asset, side, quantity: px, entryPrice: px.optional(), stop: px, takeProfit: px, note, clientId,
});
export const reduceSchema = z
  .object({ ...position, type: z.enum(["market", "stop_market", "take_profit_market"]), triggerPrice: px.optional() })
  .refine((r) => r.type === "market" || r.triggerPrice !== undefined, {
    message: "triggerPrice is required for stop_market / take_profit_market",
    path: ["triggerPrice"],
  });
export const moveStopSchema = z.object({ ...position, triggerPrice: px });
export const closeSchema = z.object(position);
export const cancelSchema = z.object({ orderId: id, note });

/** Stop and take-profit must sit on opposite sides of the reference price, the right way round. */
export function bracketError(s: "long" | "short", ref: number, stop: number, tp: number): string | null {
  const ok = s === "long" ? stop < ref && ref < tp : tp < ref && ref < stop;
  return ok
    ? null
    : s === "long"
      ? `Long needs stop < ${ref} < take profit (got stop ${stop}, TP ${tp})`
      : `Short needs take profit < ${ref} < stop (got stop ${stop}, TP ${tp})`;
}

/** A reduce-only stop / take-profit must not trigger immediately: it has to sit on the protective side of the mid. */
export function triggerError(positionSide: "long" | "short", type: string, trigger: number, mid: number): string | null {
  const below = (positionSide === "long") === (type === "stop_market");
  return (below ? trigger < mid : trigger > mid)
    ? null
    : `${positionSide} ${type} trigger must be ${below ? "below" : "above"} the mid ${mid} (got ${trigger})`;
}

/** Quantity must be a whole number of the asset's size ticks; reject rather than round. */
export function qtyError(a: z.infer<typeof asset>, qty: number): string | null {
  const d = 10 ** DECIMALS[a];
  return Math.abs(qty * d - Math.round(qty * d)) < 1e-6 ? null : `quantity: ${a} allows at most ${DECIMALS[a]} decimals`;
}
