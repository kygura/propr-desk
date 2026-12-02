import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { agentConfigOrFail, agentRoutes, ntfyPush, watchdogCheck } from "./agent.js";
import { fetchCandles } from "./candles.js";
import { entryGuardError, looserStopError, tightestStop } from "./guards.js";
import { ASSETS } from "./assets.js";
import { queueNotify, type OrderEvent } from "./notify.js";
import * as propr from "./propr.js";
import { asset, bracketError, waitingLegIds, bracketSchema, cancelSchema, capError, closeSchema, exposureUsd, leverageChangeError, leverageGuardError, leverageSchema, moveStopSchema, qtyError, reduceSchema, triggerError } from "./schema.js";
export { bracketError, bracketSchema, cancelSchema, closeSchema, moveStopSchema, qtyError, reduceSchema, triggerError };

const COOKIE = "session"; // sent as __Host-session (Secure, Path=/, no Domain)
const SESSION_MS = 24 * 3600 * 1000;
const MIN_PASSWORD = 24;
const MIN_SECRET = 32;
const LOGIN_FAIL_DELAY_MS = 1000;

const loginSchema = z.object({ password: z.string().min(1).max(200) });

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
/** The legs of a resting entry (an unfilled ladder rung, or the remainder of a part-filled one) are not the position's stop: a new stop or a close leaves them, or the entry fills later with no stop. */
const waitingLegs = (working: any[]) => { const ids = waitingLegIds(working); return (o: any) => ids.has(o.orderId); };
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
const WRITES = new Set(["POST", "PUT"]);
app.use("*", csrf()); // rejects cross-origin form-type posts
// csrf() ignores JSON bodies; browsers always send Origin on cross-origin POST, so a foreign Origin is rejected.
// No Origin = non-browser client (TUI/curl), which still needs the session cookie.
app.use("*", async (c, next) => {
  const origin = c.req.header("origin");
  if (WRITES.has(c.req.method) && origin && new URL(origin).host !== new URL(c.req.url).host) {
    return c.json({ error: "Forbidden origin" }, 403);
  }
  await next();
});
app.use("*", async (c, next) => {
  if (WRITES.has(c.req.method) && !c.req.header("content-type")?.toLowerCase().startsWith("application/json")) {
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

// External watchdog (a scheduler calls it every few minutes): bearer WATCHDOG_TOKEN, no session. Pushes to the phone when the agent goes stale or returns.
app.post("/watchdog", async (c) => {
  const token = process.env.WATCHDOG_TOKEN ?? "";
  const given = c.req.header("authorization")?.replace(/^Bearer /, "") ?? "";
  if (token.length < 24 || !timingSafeEqual(sha(given), sha(token))) return c.json({ error: "Unauthorized" }, 401);
  return c.json(await watchdogCheck(ntfyPush));
});

// Everything registered below requires a valid, unexpired, correctly signed session cookie.
app.use("*", async (c, next) => {
  const v = await getSignedCookie(c, sessionKey(), COOKIE, "host");
  if (!v || !(Number(v) > Date.now())) return c.json({ error: "Unauthorized" }, 401);
  await next();
});

app.route("/agent", agentRoutes);

app.get("/state", async (c) => {
  const [account, positions, orders, mids] = await Promise.all([
    propr.getAccount(),
    propr.getPositions(),
    propr.getWorkingOrders(),
    propr.getMids().catch(() => ({})),
  ]);
  return c.json({ account, positions, orders, mids });
});

app.get("/leaderboard", async (c) => c.json(await propr.getLeaderboard()));

async function liveMid(a: z.infer<typeof asset>): Promise<number> {
  const mid = (await propr.getMids())[a]!;
  if (!Number.isFinite(mid)) throw new propr.UpstreamError(502, "No live mid price available");
  return mid;
}

app.post("/bracket", async (c) => {
  const a = await parse(bracketSchema, c);
  const bad = qtyError(a.asset, a.quantity);
  if (bad) return c.json({ error: bad }, 400);
  if (a.entryPrice !== undefined) {
    const err = bracketError(a.side, a.entryPrice, a.stop, a.takeProfit);
    if (err) return c.json({ error: err }, 400);
  }
  const mid = await liveMid(a.asset);
  const ref = a.entryPrice ?? mid;
  const err = bracketError(a.side, ref, a.stop, a.takeProfit);
  if (err) return c.json({ error: err }, 400);
  if (a.quantity * ref > maxNotional()) {
    return c.json({ error: `Notional ${Math.round(a.quantity * ref)} exceeds MAX_NOTIONAL ${maxNotional()}` }, 400);
  }
  // Strict (the default): opening orders are limits that rest, with a stop that is not noise-sized and a reward worth the risk (shared with the agent).
  // Structural: the web / TUI user opted out of those, the account guards below stay. An upkeep re-place (the agent re-creating its own bracket at a lower leverage) is structural too.
  const cfg = await agentConfigOrFail();
  if (cfg.manualEntryRules === "strict" && !a.upkeep) {
    let candles5m, candles4h;
    try {
      const fast = { timeoutMs: 8_000, cacheMs: 60_000 }; // a Vercel function must not hang on Hyperliquid
      [candles5m, candles4h] = await Promise.all([fetchCandles(a.asset, "5m", 2, fast), fetchCandles(a.asset, "4h", 200, fast)]);
    } catch (e) {
      throw new propr.UpstreamError(502, `Cannot verify the entry: candles unavailable (${(e as Error).message})`);
    }
    const entryErr = entryGuardError({ side: a.side, entry: a.entryPrice, mid, stop: a.stop, tp: a.takeProfit, cfg, now: Date.now(), candles5m, candles4h });
    if (entryErr) return c.json({ error: entryErr }, 400);
  }
  // The market's tournament cap and leverage rules need the account's own state; any failure to read it refuses the order.
  const [margin, positions, working, mids] = await Promise.all([
    propr.getMarginConfig(a.asset), propr.getPositions(), propr.getWorkingOrders(), propr.getMids().catch(() => ({}) as Record<string, number>),
  ]);
  const capErr = capError(a.asset, exposureUsd(a.asset, positions, working, mids), a.quantity * ref);
  if (capErr) return c.json({ error: capErr }, 400);
  const levErr = leverageGuardError({ asset: a.asset, side: a.side, ref, stop: a.stop, leverage: margin.leverage, marginMode: margin.marginMode });
  if (levErr) return c.json({ error: levErr }, 400);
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

  // Stops only tighten: a new stop looser than the one protecting the position is refused before anything is placed.
  const closing = a.positionSide === "long" ? "sell" : "buy"; // the order side that closes this position (the reported positionSide of a reduce-only leg is not reliable)
  const book = await propr.getWorkingOrders(), waiting0 = waitingLegs(book);
  const before = book.filter((o) => /stop/.test(o.type) && o.reduceOnly === true && o.asset === a.asset && o.side === closing && !waiting0(o)); // the position's own stops: an unfilled rung's leg is not the bar to tighten against
  const loose = looserStopError(a.positionSide, a.triggerPrice, tightestStop(a.positionSide, before.map((o) => Number(o.triggerPrice))));
  if (loose) return c.json({ error: loose }, 400);

  const response = await propr.placeReduce({ ...a, type: "stop_market" }, a.clientId);
  let problem = orderProblems(response, 1);
  let result = { cancelled: [] as string[], failed: [] as { orderId: string; error: string }[] };
  if (!problem) {
    const newId = orderIds(response)[0];
    try {
      const working = await propr.getWorkingOrders();
      if (working.some((o) => o.orderId === newId)) {
        const waiting = waitingLegs(working);
        const old = working.filter((o) => o.type === "stop_market" && sameLeg(o, a) && o.orderId !== newId && !waiting(o));
        result = await cancelAll(old);
      } else {
        problem = "New stop is not working; old stops left in place";
      }
    } catch {
      problem = "Could not verify the new stop; old stops left in place";
    }
  }
  const warn = result.failed.length ? `; ${result.failed.length} old stop(s) not cancelled` : "";
  const kept = book.filter((o) => /stop/.test(o.type) && o.reduceOnly === true && sameLeg(o, a) && waiting0(o)).length;
  return finish(c, {
    action: "move-stop", note: a.note, request: a, details: result,
    summary: `MOVE STOP ${a.positionSide.toUpperCase()} ${a.asset} to ${a.triggerPrice}, cancelled ${result.cancelled.length} old${warn}${withNote(a)}`,
  }, response, problem, { ...result, ...(kept && !problem ? { warning: `${kept} stop leg(s) of entries still resting were left at their own trigger: they protect those entries when they fill` } : {}) });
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
        const working = await propr.getWorkingOrders(), waiting = waitingLegs(working);
        // the legs of the position, and the remainder of a part-filled entry on this side (it would refill what was just closed; its legs go with it)
        const left = working.filter((o) => sameLeg(o, a) && ((o.reduceOnly === true && !waiting(o)) || (o.reduceOnly !== true && o.type === "limit" && o.status === "partially_filled")));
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


// proprLimit is Propr's own advisory cap: shown next to ours, never enforced (the account runs above it).
app.get("/leverage", async (c) =>
  c.json(await Promise.all(asset.options.map(async (a) => {
    const [cfg, proprLimit] = await Promise.all([propr.getMarginConfig(a).then((v) => v, (e) => e as Error), propr.getProprLimit(a)]);
    if (cfg instanceof Error) return { asset: a, error: String(cfg.message).slice(0, 200) };
    const { configId: _, ...rest } = cfg;
    return { ...rest, max: ASSETS[a].maxLeverage, proprLimit };
  }))),
);

// Leverage is chosen before the fill: it can be changed up or down while no position is open (Propr refuses while any order rests: 13307, and a position always has its stop resting, so with a position it is refused here). Our one guard: every stop on the asset (open positions and resting
// entries) must stay inside the liquidation buffer at the new leverage. A lower leverage needs more margin: if Propr refuses, its error reaches the caller as it is.
app.put("/leverage", async (c) => {
  const a = await parse(leverageSchema, c);
  const [positions, working] = await Promise.all([propr.getPositions(), propr.getWorkingOrders()]);
  if (positions.some((p: any) => p.asset === a.asset)) {
    return c.json({ error: `${ASSETS[a.asset].label}: leverage is fixed once a position is open (Propr rejects changes while its stop rests); manage it with the stop or size` }, 409);
  }
  const bad = leverageChangeError(a.asset, a.leverage, positions, working);
  if (bad) return c.json({ error: bad }, 409);
  const before = await propr.getMarginConfig(a.asset);
  let response;
  try {
    response = await propr.setMarginConfig(before.configId, a.asset, a.leverage);
  } catch (e) {
    const msg = String((e as Error).message);
    if (/13307|margin_config_has_open_orders/.test(msg)) {
      return c.json({ error: `${ASSETS[a.asset].label} has working orders: Propr changes leverage only while no order rests on the asset (cancelling an entry also cancels its stop and take-profit legs). Cancel them first, or let the agent's set_leverage cancel and re-place its entries. Propr said: ${msg}` }, 409);
    }
    throw e;
  }
  // what Propr reports now: the leverage and each position's liquidation price
  const [after, now] = await Promise.all([propr.getMarginConfig(a.asset).catch(() => null), propr.getPositions().catch(() => null)]);
  return finish(c, {
    action: "leverage", note: a.note, request: a,
    summary: `LEVERAGE ${a.asset} ${before.leverage}x ${before.marginMode} -> ${a.leverage}x isolated${withNote(a)}`,
  }, response, null, {
    ...(after && { leverage: after.leverage, marginMode: after.marginMode }),
    ...(now && { positions: now.filter((p: any) => p.asset === a.asset).map((p: any) => ({ positionId: p.positionId, positionSide: p.positionSide, quantity: p.quantity, entryPrice: p.entryPrice, liquidationPrice: p.liquidationPrice ?? null })) }),
  });
});
