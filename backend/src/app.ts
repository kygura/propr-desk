import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { queueNotify, type OrderEvent } from "./notify.js";
import * as propr from "./propr.js";
import { DECIMALS } from "./propr.js";

const COOKIE = "session"; // sent as __Host-session (Secure, Path=/, no Domain)
const SESSION_MS = 24 * 3600 * 1000;
const MIN_PASSWORD = 24;
const MIN_SECRET = 32;
const LOGIN_FAIL_DELAY_MS = 1000;

const asset = z.enum(["xyz:SP500", "xyz:XYZ100"]);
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

const maxNotional = () => Number(process.env.MAX_NOTIONAL) || 2_000_000;

export const misconfigured = () =>
  (process.env.APP_PASSWORD?.length ?? 0) < MIN_PASSWORD || (process.env.SESSION_SECRET?.length ?? 0) < MIN_SECRET;

const sha = (s: string) => createHash("sha256").update(s).digest();
// Signing key includes the password, so rotating APP_PASSWORD revokes every live session.
const sessionKey = () => `${process.env.SESSION_SECRET}:${process.env.APP_PASSWORD}`;

async function parse<T extends z.ZodType>(schema: T, c: Context): Promise<z.infer<T>> {
  return schema.parse(await c.req.json().catch(() => undefined));
}

const orderIds = (r: any): string[] => (Array.isArray(r?.data) ? r.data.map((o: any) => o.orderId).filter(Boolean) : []);

/** Null when Propr returned exactly `expected` orders and none were rejected. */
function orderProblems(r: any, expected: number): string | null {
  const orders: any[] = Array.isArray(r?.data) ? r.data : [];
  if (orders.length !== expected) return `Expected ${expected} order(s) from Propr, got ${orders.length}`;
  const bad = orders.filter((o) => o.status === "rejected");
  if (!bad.length) return null;
  const why = (o: any) => o.rejectionReason ?? o.rejectReason ?? o.reason ?? o.message ?? "";
  return `Rejected by Propr: ${bad.map((o) => `${o.type ?? "order"} ${why(o)}`.trim()).join("; ")}`.slice(0, 200);
}

/** Notify (never delaying the response) and answer: 200 on success, 502 with the problem otherwise. */
function finish(c: Context, event: Omit<OrderEvent, "orderIds" | "response">, response: any, problem: string | null, extra: object = {}) {
  const ids = orderIds(response);
  const notify = queueNotify({
    ...event, orderIds: ids, response,
    summary: problem ? `FAILED (${problem}) ${event.summary}` : event.summary,
  });
  return problem
    ? c.json({ ok: false, error: problem, orderIds: ids, notify, propr: response, ...extra }, 502)
    : c.json({ ok: true, orderIds: ids, notify, propr: response, ...extra });
}

async function cancelAll(orders: any[]) {
  const results = await Promise.allSettled(orders.map((o) => propr.cancelOrder(o.orderId)));
  const cancelled: string[] = [];
  const failed: { orderId: string; error: string }[] = [];
  results.forEach((r, i) => {
    const orderId = orders[i].orderId;
    if (r.status === "fulfilled") cancelled.push(orderId);
    else failed.push({ orderId, error: String(r.reason?.message ?? r.reason).slice(0, 200) });
  });
  return { cancelled, failed };
}

const sameLeg = (o: any, a: { asset: string; positionSide: string }) => o.asset === a.asset && o.positionSide === a.positionSide;
const withNote = (a: { note?: string }) => (a.note ? ` | ${a.note}` : "");

export const app = new Hono().basePath("/api");

app.onError((e, c) => {
  if (e instanceof HTTPException) return e.getResponse(); // e.g. 403 from csrf()
  if (e instanceof z.ZodError) {
    return c.json({ error: e.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") }, 400);
  }
  if (e instanceof propr.UpstreamError) {
    return c.json({ error: e.message }, e.status === 504 ? 504 : e.status >= 400 && e.status < 500 ? 400 : 502);
  }
  console.error(e);
  return c.json({ error: "Internal error" }, 500);
});

app.use("*", async (c, next) => {
  if (misconfigured()) {
    console.error(`APP_PASSWORD (>= ${MIN_PASSWORD} chars) and SESSION_SECRET (>= ${MIN_SECRET} chars) must be set`);
    return c.json({ error: "misconfigured" }, 500);
  }
  await next();
});
app.use("*", csrf()); // rejects cross-origin form-type posts
// csrf() ignores JSON bodies; browsers always send Origin on cross-origin POST, so a foreign Origin is rejected.
// No Origin = non-browser client (TUI/curl), which still needs the session cookie.
app.use("*", async (c, next) => {
  const origin = c.req.header("origin");
  if (c.req.method === "POST" && origin && new URL(origin).host !== new URL(c.req.url).host) {
    return c.json({ error: "Forbidden origin" }, 403);
  }
  await next();
});
app.use("*", async (c, next) => {
  if (c.req.method === "POST" && !c.req.header("content-type")?.toLowerCase().startsWith("application/json")) {
    return c.json({ error: "Content-Type must be application/json" }, 415);
  }
  await next();
});

app.post("/login", async (c) => {
  const { password } = await parse(loginSchema, c);
  if (!timingSafeEqual(sha(password), sha(process.env.APP_PASSWORD!))) {
    await new Promise((r) => setTimeout(r, LOGIN_FAIL_DELAY_MS)); // slow down guessing
    return c.json({ error: "Wrong password" }, 401);
  }
  await setSignedCookie(c, COOKIE, String(Date.now() + SESSION_MS), sessionKey(), {
    prefix: "host", path: "/", httpOnly: true, secure: true, sameSite: "Strict", maxAge: SESSION_MS / 1000,
  });
  return c.json({ ok: true });
});

app.post("/logout", (c) => {
  deleteCookie(c, COOKIE, { prefix: "host", path: "/", secure: true });
  return c.json({ ok: true });
});

// Everything registered below requires a valid, unexpired, correctly signed session cookie.
app.use("*", async (c, next) => {
  const v = await getSignedCookie(c, sessionKey(), COOKIE, "host");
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

async function liveMid(a: z.infer<typeof asset>): Promise<number> {
  const mid = (await propr.getMids())[a]!;
  if (!Number.isFinite(mid)) throw new propr.UpstreamError(502, "No live mid price available");
  return mid;
}

app.post("/bracket", async (c) => {
  const a = await parse(bracketSchema, c);
  const bad = qtyError(a.asset, a.quantity);
  if (bad) return c.json({ error: bad }, 400);
  const ref = a.entryPrice ?? (await liveMid(a.asset));
  const err = bracketError(a.side, ref, a.stop, a.takeProfit);
  if (err) return c.json({ error: err }, 400);
  if (a.quantity * ref > maxNotional()) {
    return c.json({ error: `Notional ${Math.round(a.quantity * ref)} exceeds MAX_NOTIONAL ${maxNotional()}` }, 400);
  }
  const response = await propr.placeBracket(a, a.clientId);
  const entry = a.entryPrice ? `limit ${a.entryPrice}` : `market (~${ref})`;
  return finish(c, {
    action: "bracket", note: a.note, request: a,
    summary: `BRACKET ${a.side.toUpperCase()} ${a.quantity} ${a.asset} entry ${entry}, stop ${a.stop}, TP ${a.takeProfit}${withNote(a)}`,
  }, response, orderProblems(response, 3));
});

// Reduce-only orders can't add exposure, so they are not subject to MAX_NOTIONAL (it would block closing a big position).
app.post("/reduce", async (c) => {
  const a = await parse(reduceSchema, c);
  const bad = qtyError(a.asset, a.quantity);
  if (bad) return c.json({ error: bad }, 400);
  if (a.type !== "market") {
    const err = triggerError(a.positionSide, a.type, a.triggerPrice!, await liveMid(a.asset));
    if (err) return c.json({ error: err }, 400);
  }
  const response = await propr.placeReduce(a, a.clientId);
  const trig = a.triggerPrice ? ` @ ${a.triggerPrice}` : "";
  return finish(c, {
    action: "reduce", note: a.note, request: a,
    summary: `REDUCE ${a.positionSide.toUpperCase()} ${a.quantity} ${a.asset} ${a.type}${trig}${withNote(a)}`,
  }, response, orderProblems(response, 1));
});

// Place the new stop, confirm it is working, and only then cancel the other stops for this asset+side.
app.post("/move-stop", async (c) => {
  const a = await parse(moveStopSchema, c);
  const bad = qtyError(a.asset, a.quantity);
  if (bad) return c.json({ error: bad }, 400);
  const err = triggerError(a.positionSide, "stop_market", a.triggerPrice, await liveMid(a.asset));
  if (err) return c.json({ error: err }, 400);

  const response = await propr.placeReduce({ ...a, type: "stop_market" }, a.clientId);
  let problem = orderProblems(response, 1);
  let result = { cancelled: [] as string[], failed: [] as { orderId: string; error: string }[] };
  if (!problem) {
    const newId = orderIds(response)[0];
    try {
      const working = await propr.getWorkingOrders();
      if (working.some((o) => o.orderId === newId)) {
        const old = working.filter((o) => o.type === "stop_market" && sameLeg(o, a) && o.orderId !== newId);
        result = await cancelAll(old);
      } else {
        problem = "New stop is not working; old stops left in place";
      }
    } catch {
      problem = "Could not verify the new stop; old stops left in place";
    }
  }
  const warn = result.failed.length ? `; ${result.failed.length} old stop(s) not cancelled` : "";
  return finish(c, {
    action: "move-stop", note: a.note, request: a, details: result,
    summary: `MOVE STOP ${a.positionSide.toUpperCase()} ${a.asset} to ${a.triggerPrice}, cancelled ${result.cancelled.length} old${warn}${withNote(a)}`,
  }, response, problem, result);
});

// Market-close the whole position, then (only once it is filled) drop its leftover reduce-only orders.
app.post("/close", async (c) => {
  const a = await parse(closeSchema, c);
  const bad = qtyError(a.asset, a.quantity);
  if (bad) return c.json({ error: bad }, 400);

  const response = await propr.placeReduce({ ...a, type: "market" }, a.clientId);
  const problem = orderProblems(response, 1);
  let result = { cancelled: [] as string[], failed: [] as { orderId: string; error: string }[], warning: undefined as string | undefined };
  if (!problem) {
    if (response.data[0].status !== "filled") {
      result.warning = "Close not confirmed filled; protective orders left in place";
    } else {
      try {
        const left = (await propr.getWorkingOrders()).filter((o) => o.reduceOnly === true && sameLeg(o, a));
        result = { ...result, ...(await cancelAll(left)) };
      } catch {
        result.warning = "Closed, but could not list leftover orders; cancel them manually";
      }
    }
  }
  const warn = result.warning ?? (result.failed.length ? `${result.failed.length} leftover order(s) not cancelled` : "");
  return finish(c, {
    action: "close", note: a.note, request: a, details: result,
    summary: `CLOSE ${a.positionSide.toUpperCase()} ${a.quantity} ${a.asset} market, cancelled ${result.cancelled.length} leftover${warn ? `; ${warn}` : ""}${withNote(a)}`,
  }, response, problem, result);
});

app.post("/cancel", async (c) => {
  const a = await parse(cancelSchema, c);
  const response = await propr.cancelOrder(a.orderId);
  return finish(c, {
    action: "cancel", note: a.note, request: a,
    summary: `CANCEL ${a.orderId}${withNote(a)}`,
  }, response, null);
});
