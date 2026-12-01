import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { getSignedCookie, setSignedCookie, deleteCookie } from "hono/cookie";
import { z } from "zod";
import { notify, type OrderEvent } from "./notify";
import * as propr from "./propr";

const COOKIE = "session";
const SESSION_MS = 7 * 24 * 3600 * 1000;

const asset = z.enum(["xyz:SP500", "xyz:XYZ100"]);
const side = z.enum(["long", "short"]);
const px = z.number().positive();
const note = z.string().max(500).optional();
// Ids go straight into URL paths, so only allow URN-ish characters (and no leading dot).
const id = z.string().regex(/^[A-Za-z0-9:_-][A-Za-z0-9:_.-]{0,100}$/);

export const bracketSchema = z.object({
  asset, side, quantity: px, entryPrice: px.optional(), stop: px, takeProfit: px, note,
});
export const reduceSchema = z
  .object({
    positionId: id, asset, positionSide: side, quantity: px,
    type: z.enum(["market", "stop_market", "take_profit_market"]),
    triggerPrice: px.optional(), note,
  })
  .refine((r) => r.type === "market" || r.triggerPrice !== undefined, {
    message: "triggerPrice is required for stop_market / take_profit_market",
    path: ["triggerPrice"],
  });
export const cancelSchema = z.object({ orderId: id, note });
const loginSchema = z.object({ password: z.string().min(1).max(200) });

/** Stop and take-profit must sit on opposite sides of the reference price, the right way round. */
export function bracketError(s: "long" | "short", ref: number, stop: number, tp: number): string | null {
  const ok = s === "long" ? stop < ref && ref < tp : tp < ref && ref < stop;
  return ok
    ? null
    : s === "long"
      ? `Long needs stop < ${ref} < take profit (got stop ${stop}, TP ${tp})`
      : `Short needs take profit < ${ref} < stop (got stop ${stop}, TP ${tp})`;
}

const sha = (s: string) => createHash("sha256").update(s).digest();
const sessionSecret = () => {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 16) throw new Error("SESSION_SECRET is missing or too short");
  return s;
};

async function parse<T extends z.ZodType>(schema: T, c: Context): Promise<z.infer<T>> {
  return schema.parse(await c.req.json().catch(() => undefined));
}

const orderIds = (r: any): string[] => (Array.isArray(r?.data) ? r.data.map((o: any) => o.orderId).filter(Boolean) : []);

async function finish(c: Context, event: Omit<OrderEvent, "orderIds" | "response">, response: any) {
  const full = { ...event, orderIds: orderIds(response), response };
  return c.json({ ok: true, orderIds: full.orderIds, notify: await notify(full), propr: response });
}

export const app = new Hono().basePath("/api");

app.onError((e, c) => {
  if (e instanceof z.ZodError) {
    return c.json({ error: e.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") }, 400);
  }
  if (e instanceof propr.UpstreamError) return c.json({ error: e.message }, e.status >= 400 && e.status < 500 ? 400 : 502);
  console.error(e);
  return c.json({ error: e.message || "Internal error" }, 500);
});

app.post("/login", async (c) => {
  const { password } = await parse(loginSchema, c);
  const expected = process.env.APP_PASSWORD;
  if (!expected) throw new Error("APP_PASSWORD is not set");
  if (!timingSafeEqual(sha(password), sha(expected))) return c.json({ error: "Wrong password" }, 401);
  await setSignedCookie(c, COOKIE, String(Date.now() + SESSION_MS), sessionSecret(), {
    path: "/", httpOnly: true, secure: true, sameSite: "Strict", maxAge: SESSION_MS / 1000,
  });
  return c.json({ ok: true });
});

app.post("/logout", (c) => {
  deleteCookie(c, COOKIE, { path: "/" });
  return c.json({ ok: true });
});

// Everything registered below requires a valid, unexpired, correctly signed session cookie.
app.use("*", async (c, next) => {
  const v = await getSignedCookie(c, sessionSecret(), COOKIE);
  if (!v || !(Number(v) > Date.now())) return c.json({ error: "Unauthorized" }, 401);
  await next();
});

app.get("/state", async (c) => {
  const [account, positions, orders, mids] = await Promise.all([
    propr.getAccount(),
    propr.getPositions(),
    propr.getWorkingOrders(),
    propr.getMids().catch(() => ({})),
  ]);
  return c.json({ account, positions, orders, mids });
});

app.post("/bracket", async (c) => {
  const a = await parse(bracketSchema, c);
  const ref = a.entryPrice ?? (await propr.getMids())[a.asset];
  if (!Number.isFinite(ref)) return c.json({ error: "No live mid price available" }, 502);
  const err = bracketError(a.side, ref!, a.stop, a.takeProfit);
  if (err) return c.json({ error: err }, 400);
  const response = await propr.placeBracket(a);
  const entry = a.entryPrice ? `limit ${a.entryPrice}` : `market (~${ref})`;
  return finish(c, {
    action: "bracket", note: a.note, request: a,
    summary: `BRACKET ${a.side.toUpperCase()} ${a.quantity} ${a.asset} entry ${entry}, stop ${a.stop}, TP ${a.takeProfit}${a.note ? ` | ${a.note}` : ""}`,
  }, response);
});

app.post("/reduce", async (c) => {
  const a = await parse(reduceSchema, c);
  const response = await propr.placeReduce(a);
  const trig = a.triggerPrice ? ` @ ${a.triggerPrice}` : "";
  return finish(c, {
    action: "reduce", note: a.note, request: a,
    summary: `REDUCE ${a.positionSide.toUpperCase()} ${a.quantity} ${a.asset} ${a.type}${trig}${a.note ? ` | ${a.note}` : ""}`,
  }, response);
});

app.post("/cancel", async (c) => {
  const a = await parse(cancelSchema, c);
  const response = await propr.cancelOrder(a.orderId);
  return finish(c, {
    action: "cancel", note: a.note, request: a,
    summary: `CANCEL ${a.orderId}${a.note ? ` | ${a.note}` : ""}`,
  }, response);
});
