import { afterEach, beforeEach, describe, expect, test } from "bun:test";

// Fake credentials: tests must never reach the real Propr account.
const PASSWORD = "pw-for-tests-0123456789abcdef";
process.env.PROPR_API_KEY = "test-key";
process.env.PROPR_ACCOUNT_ID = "urn:prp-account:TEST";
process.env.APP_PASSWORD = PASSWORD;
process.env.SESSION_SECRET = "s".repeat(32);

import { app, bracketError, bracketSchema, qtyError, triggerError } from "../src/app";
import { ASSET_IDS, ASSET_LIST, ASSETS, targetFor } from "../src/assets";
import { MAX_LEVERAGE, parseProprLimit } from "../src/limits";
import { capError, exposureUsd, leverageError, leverageGuardError, liquidationStopError } from "../src/schema";
import { notify, queueNotify } from "../src/notify";
import { resetLimitsCache } from "../src/propr";
import { deriveUlid, ulid } from "../src/ulid";

const realFetch = globalThis.fetch;
type Call = { url: string; method: string; headers: Record<string, string>; body: any };
let calls: Call[] = [];
let working: any[] = []; // what Propr "has" as working orders
let positions: any[] = []; // and as open positions
let place: (body: any) => Response; // handler for POST /orders

const okPlace = (body: any) => {
  const created = body.orders.map((o: any) => ({ orderId: `urn:prp-order:${o.intentId}`, type: o.type, asset: o.asset, positionSide: o.positionSide, reduceOnly: o.reduceOnly, status: o.type === "market" ? "filled" : "open" }));
  working.push(...created.filter((o: any) => o.status === "open"));
  return Response.json({ data: created });
};
const rejectPlace = (body: any) =>
  Response.json({ data: body.orders.map((o: any) => ({ orderId: `urn:prp-order:${o.intentId}`, type: o.type, status: "rejected", reason: "bad price" })) });

beforeEach(() => {
  calls = [];
  working = [];
  positions = [];
  resetLimitsCache();
  place = okPlace;
  process.env.APP_PASSWORD = PASSWORD;
  process.env.SESSION_SECRET = "s".repeat(32);
  process.env.PROPR_API_KEY = "test-key";
  for (const k of ["ROUTINE_ID", "ROUTINE_TOKEN", "GITHUB_TOKEN", "GITHUB_REPO", "GITHUB_ISSUE_NUMBER", "MAX_NOTIONAL"]) delete process.env[k];
  // Every outbound call is recorded and answered here; nothing reaches the network.
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const u = String(url);
    const call = { url: u, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    if (u.includes("hyperliquid")) return Response.json({ "xyz:SP500": "7000", "xyz:XYZ100": "27000", "xyz:GOLD": "4000", "xyz:CL": "60", "xyz:BRENTOIL": "64" });
    if (u.includes("api.propr.xyz")) {
      if (call.method === "POST" && u.endsWith("/orders")) return place(call.body);
      if (call.method === "POST" && u.endsWith("/cancel")) return Response.json({}, { status: 201 });
      if (u.includes("/orders?")) return Response.json({ data: working.filter((o) => o.status === new URL(u).searchParams.get("status")) });
      if (u.endsWith("/leverage-limits/effective")) return Response.json({ defaults: { crypto: 2, index: 5 }, overrides: { "xyz:SP500": 10 } });
      if (u.includes("/margin-config/")) {
        if (call.method === "PUT") return Response.json({ configId: u.split("/").pop(), ...call.body, leverage: String(call.body.leverage) });
        const a = u.split("/margin-config/")[1]!;
        return Response.json({ configId: `urn:prp-margin-config:${a.split(":")[1]}`, asset: a, marginMode: "isolated", leverage: a === "xyz:SP500" ? "40" : a === "xyz:XYZ100" ? "25" : "1" });
      }
      if (u.endsWith("/positions?status=open")) return Response.json({ data: positions });
      return Response.json({ balance: "1000", totalUnrealizedPnl: "0", availableBalance: "900", totalInitialMargin: "100" });
    }
    return Response.json({});
  }) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const JSON_H = { "content-type": "application/json" };
async function login(): Promise<string> {
  const res = await app.request("/api/login", { method: "POST", headers: JSON_H, body: JSON.stringify({ password: PASSWORD }) });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}
const post = (path: string, cookie: string, body: unknown) =>
  app.request(`/api${path}`, { method: "POST", headers: { ...JSON_H, cookie }, body: JSON.stringify(body) });
const orderPosts = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/orders"));
const cancels = () => calls.filter((c) => c.url.endsWith("/cancel"));
const proprCalls = () => calls.filter((c) => c.url.includes("api.propr.xyz"));

describe("ulid", () => {
  test("26 Crockford chars, sortable by time", () => {
    const a = ulid(1_700_000_000_000);
    const b = ulid(1_700_000_000_001);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a.slice(0, 10) < b.slice(0, 10)).toBe(true);
    expect(ulid()).not.toBe(ulid());
  });
  test("derived ids are valid, distinct and stable", () => {
    const base = ulid();
    expect(deriveUlid(base, 0)).toBe(base);
    const ids = [0, 1, 2].map((i) => deriveUlid(base, i));
    expect(new Set(ids).size).toBe(3);
    for (const x of ids) expect(x).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(deriveUlid(base, 1)).toBe(ids[1]!);
  });
});

describe("bracket", () => {
  test("pure side checks", () => {
    expect(bracketError("long", 100, 95, 110)).toBeNull();
    expect(bracketError("long", 100, 105, 110)).not.toBeNull();
    expect(bracketError("long", 100, 95, 90)).not.toBeNull();
    expect(bracketError("short", 100, 105, 90)).toBeNull();
    expect(bracketError("short", 100, 95, 90)).not.toBeNull();
  });
  test("wrong-side stop is rejected and nothing is sent to Propr", async () => {
    const cookie = await login();
    const res = await post("/bracket", cookie, { asset: "xyz:SP500", side: "long", quantity: 1, entryPrice: 7000, stop: 7100, takeProfit: 7200 });
    expect(res.status).toBe(400);
    expect(calls.length).toBe(0);
  });
  test("market entry is checked against the live mid", async () => {
    const cookie = await login();
    const res = await post("/bracket", cookie, { asset: "xyz:SP500", side: "short", quantity: 1, stop: 6900, takeProfit: 6800 });
    expect(res.status).toBe(400); // mid is 7000, short stop must be above it
    expect(proprCalls().length).toBe(0);
  });
  test("short market bracket payload", async () => {
    const cookie = await login();
    const res = await post("/bracket", cookie, { asset: "xyz:XYZ100", side: "short", quantity: 2, stop: 27300, takeProfit: 26000 });
    expect(res.status).toBe(200);
    expect((await res.json() as any).notify).toBe("queued");
    const [c] = orderPosts();
    expect(c!.headers["User-Agent"]).toBe("propr-desk/1.0");
    expect(c!.body.orderGroupId).toMatch(/^[0-9A-Z]{26}$/);
    const o = c!.body.orders;
    expect(o.map((x: any) => [x.type, x.side, x.positionSide, x.reduceOnly, x.closePosition])).toEqual([
      ["market", "sell", "short", false, false],
      ["stop_market", "buy", "short", true, false],
      ["take_profit_market", "buy", "short", true, false],
    ]);
    expect(o[0].price).toBeUndefined();
    expect(o[0].quantity).toBe("2");
    expect(o[1].triggerPrice).toBe("27300");
    expect(o[2].triggerPrice).toBe("26000");
    for (const x of o) {
      expect(x).toMatchObject({ accountId: "urn:prp-account:TEST", exchange: "hyperliquid", productType: "perp", timeInForce: "GTC", asset: "xyz:XYZ100", base: "XYZ100", quote: "USDC" });
      expect(typeof x.quantity).toBe("string");
    }
    expect(new Set(o.map((x: any) => x.intentId)).size).toBe(3);
  });
  test("long limit bracket payload; clientId makes every id deterministic", async () => {
    const cookie = await login();
    const clientId = ulid();
    const body = { asset: "xyz:SP500", side: "long", quantity: 2.5, entryPrice: 7000, stop: 6950, takeProfit: 7100, clientId };
    expect((await post("/bracket", cookie, body)).status).toBe(200);
    expect((await post("/bracket", cookie, body)).status).toBe(200); // a retry
    const [a, b] = orderPosts();
    expect(a!.body.orderGroupId).toBe(clientId);
    expect(a!.body.orders.map((x: any) => x.intentId)).toEqual([0, 1, 2].map((i) => deriveUlid(clientId, i)));
    expect(b!.body).toEqual(a!.body);
    expect(a!.body.orders.map((x: any) => [x.type, x.side, x.positionSide, x.reduceOnly, x.price, x.triggerPrice])).toEqual([
      ["limit", "buy", "long", false, "7000", undefined],
      ["stop_market", "sell", "long", true, undefined, "6950"],
      ["take_profit_market", "sell", "long", true, undefined, "7100"],
    ]);
  });
  test("a rejected leg is a 502, not a success", async () => {
    place = rejectPlace;
    const cookie = await login();
    const res = await post("/bracket", cookie, { asset: "xyz:SP500", side: "long", quantity: 1, entryPrice: 7000, stop: 6950, takeProfit: 7100 });
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error).toContain("Rejected");
  });
  test("wrong order count from Propr is a 502", async () => {
    place = () => Response.json({ data: [] });
    const cookie = await login();
    const res = await post("/bracket", cookie, { asset: "xyz:SP500", side: "long", quantity: 1, entryPrice: 7000, stop: 6950, takeProfit: 7100 });
    expect(res.status).toBe(502);
  });
  test("notional above MAX_NOTIONAL is rejected", async () => {
    const cookie = await login();
    const big = { asset: "xyz:SP500", side: "long", quantity: 400, entryPrice: 7000, stop: 6950, takeProfit: 7100 }; // 2.8M
    expect((await post("/bracket", cookie, big)).status).toBe(400);
    expect(proprCalls().length).toBe(0);
    process.env.MAX_NOTIONAL = "100000";
    expect((await post("/bracket", cookie, { ...big, quantity: 15 })).status).toBe(400); // 105k
    expect((await post("/bracket", cookie, { ...big, quantity: 14 })).status).toBe(200); // 98k
  });
});

describe("quantity decimals and zod", () => {
  test("decimals are enforced, not rounded", async () => {
    expect(qtyError("xyz:SP500", 1.001)).toBeNull();
    expect(qtyError("xyz:SP500", 2.002)).toBeNull();
    expect(qtyError("xyz:SP500", 1.0005)).not.toBeNull();
    expect(qtyError("xyz:XYZ100", 1.0001)).toBeNull();
    expect(qtyError("xyz:XYZ100", 1.00005)).not.toBeNull();
    const cookie = await login();
    const res = await post("/bracket", cookie, { asset: "xyz:SP500", side: "long", quantity: 1.0005, entryPrice: 7000, stop: 6950, takeProfit: 7100 });
    expect(res.status).toBe(400);
    expect(calls.length).toBe(0);
  });
  test("rejects unknown assets and non-positive sizes", () => {
    const ok = { asset: "xyz:SP500", side: "long", quantity: 1, stop: 1, takeProfit: 3 };
    expect(bracketSchema.safeParse(ok).success).toBe(true);
    expect(bracketSchema.safeParse({ ...ok, asset: "BTC" }).success).toBe(false);
    expect(bracketSchema.safeParse({ ...ok, quantity: 0 }).success).toBe(false);
    expect(bracketSchema.safeParse({ ...ok, clientId: "not-a-ulid" }).success).toBe(false);
  });
});

describe("reduce", () => {
  const base = { positionId: "urn:prp-position:P1", asset: "xyz:SP500", quantity: 1.5 };
  test("long stop payload", async () => {
    const cookie = await login();
    expect((await post("/reduce", cookie, { ...base, positionSide: "long", type: "stop_market", triggerPrice: 6900 })).status).toBe(200);
    const o = orderPosts()[0]!.body.orders;
    expect(o.length).toBe(1);
    expect(o[0]).toMatchObject({ type: "stop_market", side: "sell", positionSide: "long", reduceOnly: true, closePosition: false, quantity: "1.5", triggerPrice: "6900", positionId: base.positionId });
    expect(orderPosts()[0]!.body.orderGroupId).toBeUndefined();
  });
  test("short market payload", async () => {
    const cookie = await login();
    expect((await post("/reduce", cookie, { ...base, positionSide: "short", type: "market" })).status).toBe(200);
    expect(orderPosts()[0]!.body.orders[0]).toMatchObject({ type: "market", side: "buy", positionSide: "short", reduceOnly: true, quantity: "1.5", positionId: base.positionId });
    expect(calls.some((c) => c.url.includes("hyperliquid"))).toBe(false); // closing never depends on the mid
  });
  test("wrong-side trigger is rejected before any order is sent", async () => {
    expect(triggerError("long", "stop_market", 6900, 7000)).toBeNull();
    expect(triggerError("long", "take_profit_market", 7100, 7000)).toBeNull();
    expect(triggerError("short", "stop_market", 7100, 7000)).toBeNull();
    expect(triggerError("short", "take_profit_market", 6900, 7000)).toBeNull();
    const cookie = await login();
    for (const [positionSide, type, triggerPrice] of [["long", "stop_market", 7100], ["long", "take_profit_market", 6900], ["short", "stop_market", 6900], ["short", "take_profit_market", 7100]] as const) {
      expect((await post("/reduce", cookie, { ...base, positionSide, type, triggerPrice })).status).toBe(400);
    }
    expect(orderPosts().length).toBe(0);
  });
  test("stop needs a trigger price", async () => {
    const cookie = await login();
    expect((await post("/reduce", cookie, { ...base, positionSide: "long", type: "stop_market" })).status).toBe(400);
  });
  test("a write that times out maps to 504 'state unknown'", async () => {
    globalThis.fetch = (async () => { throw new DOMException("timed out", "TimeoutError"); }) as unknown as typeof fetch;
    const cookie = await login();
    const res = await post("/reduce", cookie, { ...base, positionSide: "long", type: "market" });
    expect(res.status).toBe(504);
    expect(((await res.json()) as any).error).toContain("state unknown");
  });
});

describe("move-stop", () => {
  const body = { positionId: "urn:prp-position:P1", asset: "xyz:SP500", positionSide: "long", quantity: 1.5, triggerPrice: 6950 };
  const oldStop = { orderId: "urn:prp-order:OLD", type: "stop_market", asset: "xyz:SP500", positionSide: "long", status: "open" };
  const tp = { orderId: "urn:prp-order:TP", type: "take_profit_market", asset: "xyz:SP500", positionSide: "long", status: "open" };
  const otherAsset = { orderId: "urn:prp-order:OTHER", type: "stop_market", asset: "xyz:XYZ100", positionSide: "long", status: "open" };

  test("places the new stop, then cancels only the other stops for that asset+side", async () => {
    working = [oldStop, tp, otherAsset];
    const cookie = await login();
    const res = await post("/move-stop", cookie, body);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).cancelled).toEqual(["urn:prp-order:OLD"]);
    expect(cancels().map((c) => c.url.split("/").at(-2))).toEqual(["urn:prp-order:OLD"]);
    expect(orderPosts()[0]!.body.orders[0]).toMatchObject({ type: "stop_market", side: "sell", reduceOnly: true, triggerPrice: "6950" });
  });
  test("does NOT cancel anything when the new stop is rejected", async () => {
    working = [oldStop];
    place = rejectPlace;
    const cookie = await login();
    expect((await post("/move-stop", cookie, body)).status).toBe(502);
    expect(cancels().length).toBe(0);
  });
  test("does NOT cancel when the new stop is not actually working", async () => {
    working = [oldStop];
    place = () => Response.json({ data: [{ orderId: "urn:prp-order:GHOST", status: "open" }] }); // never shows up in the order list
    const cookie = await login();
    const res = await post("/move-stop", cookie, body);
    expect(res.status).toBe(502);
    expect(cancels().length).toBe(0);
  });
  test("rejects a stop on the wrong side of the mid", async () => {
    const cookie = await login();
    expect((await post("/move-stop", cookie, { ...body, triggerPrice: 7100 })).status).toBe(400);
    expect(orderPosts().length).toBe(0);
  });
});

describe("close", () => {
  const body = { positionId: "urn:prp-position:P1", asset: "xyz:SP500", positionSide: "long", quantity: 1.5 };
  const sl = { orderId: "urn:prp-order:SL", type: "stop_market", asset: "xyz:SP500", positionSide: "long", reduceOnly: true, status: "open" };
  const entry = { orderId: "urn:prp-order:ENTRY", type: "limit", asset: "xyz:SP500", positionSide: "long", reduceOnly: false, status: "open" };
  const shortSl = { ...sl, orderId: "urn:prp-order:SSL", positionSide: "short" };

  test("market-closes, then cancels leftover reduce-only orders for that leg only", async () => {
    working = [sl, entry, shortSl];
    const cookie = await login();
    const res = await post("/close", cookie, body);
    expect(res.status).toBe(200);
    expect(orderPosts()[0]!.body.orders[0]).toMatchObject({ type: "market", side: "sell", reduceOnly: true, positionId: body.positionId });
    expect(cancels().map((c) => c.url.split("/").at(-2))).toEqual(["urn:prp-order:SL"]);
  });
  test("keeps protective orders when the close is not confirmed filled", async () => {
    working = [sl];
    place = () => Response.json({ data: [{ orderId: "urn:prp-order:C", status: "open" }] });
    const cookie = await login();
    const res: any = await (await post("/close", cookie, body)).json();
    expect(res.warning).toContain("not confirmed");
    expect(cancels().length).toBe(0);
  });
  test("a rejected close cancels nothing", async () => {
    working = [sl];
    place = rejectPlace;
    const cookie = await login();
    expect((await post("/close", cookie, body)).status).toBe(502);
    expect(cancels().length).toBe(0);
  });
});

describe("working orders", () => {
  test("queried per status so a long history cannot hide stops", async () => {
    const cookie = await login();
    expect((await app.request("/api/state", { headers: { cookie } })).status).toBe(200);
    const statuses = calls.filter((c) => c.url.includes("/orders?")).map((c) => new URL(c.url).searchParams.get("status")).sort();
    expect(statuses).toEqual(["open", "partially_filled", "pending"]);
    expect(calls.some((c) => c.url.includes("limit=50"))).toBe(false);
  });
});

describe("auth", () => {
  test("protected routes return 401 without a cookie", async () => {
    for (const [m, p] of [["GET", "/api/state"], ["POST", "/api/bracket"], ["POST", "/api/reduce"], ["POST", "/api/cancel"], ["POST", "/api/move-stop"], ["POST", "/api/close"]] as const) {
      expect((await app.request(p, { method: m, headers: JSON_H })).status).toBe(401);
    }
    expect(calls.length).toBe(0);
  });
  test("forged cookie is rejected", async () => {
    expect((await app.request("/api/state", { headers: { cookie: "__Host-session=9999999999999.forged" } })).status).toBe(401);
  });
  test("wrong password is 401 and delayed ~1s", async () => {
    const t = Date.now();
    const res = await app.request("/api/login", { method: "POST", headers: JSON_H, body: JSON.stringify({ password: "nope" }) });
    expect(res.status).toBe(401);
    expect(Date.now() - t).toBeGreaterThanOrEqual(900);
  });
  test("cookie is __Host-session, HttpOnly Secure Strict, Path=/, 24h, no Domain", async () => {
    const res = await app.request("/api/login", { method: "POST", headers: JSON_H, body: JSON.stringify({ password: PASSWORD }) });
    const sc = res.headers.get("set-cookie")!;
    expect(sc).toMatch(/^__Host-session=/);
    expect(sc).toMatch(/HttpOnly/i);
    expect(sc).toMatch(/Secure/i);
    expect(sc).toMatch(/SameSite=Strict/i);
    expect(sc).toMatch(/Path=\//);
    expect(sc).toMatch(/Max-Age=86400/);
    expect(sc).not.toMatch(/Domain/i);
    expect((await app.request("/api/state", { headers: { cookie: sc.split(";")[0]! } })).status).toBe(200);
  });
  test("rotating APP_PASSWORD revokes existing sessions", async () => {
    const cookie = await login();
    process.env.APP_PASSWORD = "a-different-password-0123456789";
    expect((await app.request("/api/state", { headers: { cookie } })).status).toBe(401);
  });
  test("weak or missing secrets answer 500 misconfigured", async () => {
    process.env.APP_PASSWORD = "too-short";
    let res = await app.request("/api/login", { method: "POST", headers: JSON_H, body: JSON.stringify({ password: "too-short" }) });
    expect(res.status).toBe(500);
    expect(((await res.json()) as any).error).toBe("misconfigured");
    process.env.APP_PASSWORD = PASSWORD;
    process.env.SESSION_SECRET = "short";
    res = await app.request("/api/state");
    expect(res.status).toBe(500);
  });
});

describe("request hardening", () => {
  test("cross-origin form-type posts are blocked by CSRF", async () => {
    const res = await app.request("http://desk.example/api/login", {
      method: "POST", headers: { "content-type": "text/plain", origin: "https://evil.example" }, body: "{}",
    });
    expect(res.status).toBe(403);
  });
  test("non-JSON content types are refused with 415", async () => {
    const res = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/xml" }, body: "<a/>" });
    expect(res.status).toBe(415);
    const cookie = await login();
    const r2 = await app.request("/api/cancel", { method: "POST", headers: { cookie, "content-type": "application/xml" }, body: "{}" });
    expect(r2.status).toBe(415);
    expect(proprCalls().length).toBe(0);
  });
  test("unexpected errors return a generic 500 without detail", async () => {
    const cookie = await login();
    delete process.env.PROPR_API_KEY;
    const res = await app.request("/api/state", { headers: { cookie } });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error" });
  });
  test("Propr errors surface as short readable messages", async () => {
    globalThis.fetch = (async () => Response.json({ code: 13059, message: "x".repeat(500) }, { status: 400, headers: { "set-cookie": "secret=1" } })) as unknown as typeof fetch;
    const cookie = await login();
    const res = await app.request("/api/state", { headers: { cookie } });
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as any;
    expect(error).toStartWith("Propr 400: 13059");
    expect(error.length).toBeLessThanOrEqual(220);
    expect(error).not.toContain("secret");
  });
});

describe("notify", () => {
  const event = { action: "cancel" as const, summary: "CANCEL x", request: {}, orderIds: [], response: {} };
  test("skips all sinks when env is unset", async () => {
    expect(await notify(event)).toEqual({ routine: "skipped", github: "skipped" });
    expect(calls.length).toBe(0);
    expect(queueNotify(event)).toBe("queued");
  });
  test("failures are reported, never thrown", async () => {
    process.env.ROUTINE_ID = "r"; process.env.ROUTINE_TOKEN = "t";
    process.env.GITHUB_TOKEN = "g"; process.env.GITHUB_REPO = "o/r"; process.env.GITHUB_ISSUE_NUMBER = "1";
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    expect(await notify(event)).toEqual({ routine: "error", github: "error" });
  });
  test("both sinks fire with the right shape", async () => {
    process.env.ROUTINE_ID = "r"; process.env.ROUTINE_TOKEN = "t";
    process.env.GITHUB_TOKEN = "g"; process.env.GITHUB_REPO = "o/r"; process.env.GITHUB_ISSUE_NUMBER = "7";
    expect(await notify(event)).toEqual({ routine: "ok", github: "ok" });
    const r = calls.find((c) => c.url.includes("routines"))!;
    expect(r.headers["anthropic-beta"]).toBe("experimental-cc-routine-2026-04-01");
    expect(r.body.text).toContain("CANCEL x");
    const g = calls.find((c) => c.url === "https://api.github.com/repos/o/r/issues/7/comments")!;
    expect(g.body.body).toContain("```json");
  });
  test("the HTTP response does not wait for the sinks", async () => {
    process.env.GITHUB_TOKEN = "g"; process.env.GITHUB_REPO = "o/r"; process.env.GITHUB_ISSUE_NUMBER = "7";
    const inner = globalThis.fetch;
    globalThis.fetch = (async (u: any, i: any) => {
      if (String(u).includes("api.github.com")) await new Promise((r) => setTimeout(r, 400));
      return inner(u, i);
    }) as unknown as typeof fetch;
    const cookie = await login();
    const t = Date.now();
    const res = await post("/cancel", cookie, { orderId: "urn:prp-order:X" });
    expect(Date.now() - t).toBeLessThan(300);
    expect(((await res.json()) as any).notify).toBe("queued");
  });
});

test("foreign Origin on JSON POST is rejected before reaching Propr", async () => {
  const { app } = await import("../src/app.js");
  const res = await app.request("http://desk.test/api/cancel", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ orderId: "urn:prp-order:abc" }),
  });
  expect(res.status).toBe(403);
});

describe("leverage", () => {
  const put = (cookie: string, body: unknown) =>
    app.request("/api/leverage", { method: "PUT", headers: { ...JSON_H, cookie }, body: JSON.stringify(body) });
  const margin = (m: string) => calls.filter((c) => c.method === m && c.url.includes("/margin-config/"));

  test("validation: whole numbers from 1 to the max", () => {
    expect(leverageError(1)).toBeNull();
    expect(leverageError(MAX_LEVERAGE)).toBeNull();
    for (const bad of [0, -3, 12.5, MAX_LEVERAGE + 1, NaN]) expect(leverageError(bad)).not.toBeNull();
  });

  test("liquidation guard: the stop must stay within 80% of the distance to the estimated liquidation", () => {
    // 40x: liquidation = entry -/+ entry/40 x 0.5 = 1.25% (87.5), so the stop limit is 70 from entry
    expect(liquidationStopError("long", 7000, 6935, 40)).toBeNull();
    expect(liquidationStopError("long", 7000, 6930, 40)).not.toBeNull(); // exactly on the limit is too late
    expect(liquidationStopError("long", 7000, 6900, 40)).toContain("6912.50");
    expect(liquidationStopError("short", 7000, 7065, 40)).toBeNull();
    expect(liquidationStopError("short", 7000, 7070, 40)).not.toBeNull();
    expect(liquidationStopError("short", 7000, 7100, 40)).toContain("7087.50");
    // 10x: liquidation 5% (350), limit 280
    expect(liquidationStopError("long", 7000, 6725, 10)).toBeNull();
    expect(liquidationStopError("long", 7000, 6700, 10)).not.toBeNull();
  });

  test("GET lists leverage, margin mode and max per asset without leaking the configId", async () => {
    const res = await app.request("/api/leverage", { headers: { cookie: await login() } });
    expect(await res.json()).toEqual([
      { asset: "xyz:SP500", leverage: 40, marginMode: "isolated", max: 40, proprLimit: 10 }, // advisory: 40 is above it and still reported as is
      { asset: "xyz:XYZ100", leverage: 25, marginMode: "isolated", max: 40, proprLimit: 5 }, // no override: the index default
      { asset: "xyz:GOLD", leverage: 1, marginMode: "isolated", max: 20, proprLimit: 5 },
      { asset: "xyz:CL", leverage: 1, marginMode: "isolated", max: 10, proprLimit: 5 },
      { asset: "xyz:BRENTOIL", leverage: 1, marginMode: "isolated", max: 10, proprLimit: 5 },
    ]);
  });

  test("Propr limit parsing: override, then index default, else null", () => {
    const j = { defaults: { crypto: 2, index: 5 }, overrides: { "xyz:SP500": 10 } };
    expect(parseProprLimit(j, "xyz:SP500")).toBe(10);
    expect(parseProprLimit(j, "xyz:XYZ100")).toBe(5);
    for (const bad of [null, {}, "x", { overrides: { "xyz:SP500": "10" } }, { defaults: { index: 0 } }]) expect(parseProprLimit(bad, "xyz:SP500")).toBeNull();
  });

  test("an unreachable or broken limits endpoint gives proprLimit null and never fails the route", async () => {
    const f = globalThis.fetch;
    for (const bad of [() => new Response("boom", { status: 500 }), () => { throw new Error("offline"); }, () => new Response("not json")]) {
      resetLimitsCache();
      globalThis.fetch = (async (url: any, init: any) => String(url).endsWith("/leverage-limits/effective") ? bad() : f(url, init)) as typeof fetch;
      const res = await app.request("/api/leverage", { headers: { cookie: await login() } });
      expect(res.status).toBe(200);
      expect((await res.json() as any[]).map((e) => e.proprLimit)).toEqual([null, null, null, null, null]);
    }
  });

  test("the limits are fetched once per 10 minutes, without credentials", async () => {
    const cookie = await login();
    await app.request("/api/leverage", { headers: { cookie } });
    await app.request("/api/leverage", { headers: { cookie } });
    const hits = calls.filter((c) => c.url.endsWith("/leverage-limits/effective"));
    expect(hits).toHaveLength(1);
    expect(hits[0]!.headers["X-API-Key"]).toBeUndefined();
  });

  test("a Propr rejection of the PUT reaches the caller verbatim", async () => {
    const f = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => init?.method === "PUT" && String(url).includes("/margin-config/")
      ? Response.json({ code: "LEVERAGE_TOO_HIGH", message: "Leverage 40 exceeds the maximum of 10 for xyz:SP500" }, { status: 400 })
      : f(url, init)) as typeof fetch;
    const res = await put(await login(), { asset: "xyz:SP500", leverage: 40 });
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toContain("LEVERAGE_TOO_HIGH Leverage 40 exceeds the maximum of 10 for xyz:SP500");
  });

  test("PUT sets isolated leverage through the margin-config id and notifies", async () => {
    const res = await put(await login(), { asset: "xyz:XYZ100", leverage: 30 });
    expect(res.status).toBe(200);
    expect((await res.json() as any).notify).toBe("queued");
    const [c] = margin("PUT");
    expect(c!.url).toEndWith("/margin-config/urn:prp-margin-config:XYZ100");
    expect(c!.body).toEqual({ exchange: "hyperliquid", asset: "xyz:XYZ100", marginMode: "isolated", leverage: 30 });
  });

  test("PUT rejects bad leverage and unknown assets before touching Propr", async () => {
    const cookie = await login();
    for (const body of [{ asset: "xyz:SP500", leverage: 0 }, { asset: "xyz:SP500", leverage: MAX_LEVERAGE + 1 }, { asset: "xyz:SP500", leverage: 12.5 }, { asset: "BTC", leverage: 5 }, { asset: "xyz:SP500" }]) {
      expect((await put(cookie, body)).status).toBe(400);
    }
    expect(proprCalls().length).toBe(0);
  });

  test("PUT is refused with 409 while the asset has an open position, but not for the other asset", async () => {
    positions = [{ positionId: "p1", asset: "xyz:SP500", positionSide: "long", quantity: "1" }];
    const cookie = await login();
    const res = await put(cookie, { asset: "xyz:SP500", leverage: 20 });
    expect(res.status).toBe(409);
    expect((await res.json() as any).error).toContain("open position");
    expect(margin("PUT")).toEqual([]);
    expect((await put(cookie, { asset: "xyz:XYZ100", leverage: 20 })).status).toBe(200);
  });

  test("GET: one asset failing does not hide the other", async () => {
    const f = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => String(url).endsWith("/margin-config/xyz:SP500") ? new Response("boom", { status: 500 }) : f(url, init)) as typeof fetch;
    const res = await app.request("/api/leverage", { headers: { cookie: await login() } });
    expect(res.status).toBe(200);
    const [sp, nq] = (await res.json()) as any[];
    expect(sp.asset).toBe("xyz:SP500");
    expect(sp.error).toContain("500");
    expect(nq).toEqual({ asset: "xyz:XYZ100", leverage: 25, marginMode: "isolated", max: MAX_LEVERAGE, proprLimit: 5 });
  });

  test("PUT is refused with 409 while the asset has a working order", async () => {
    working = [{ orderId: "o1", asset: "xyz:SP500", type: "limit", status: "open" }];
    const cookie = await login();
    const res = await put(cookie, { asset: "xyz:SP500", leverage: 20 });
    expect(res.status).toBe(409);
    expect((await res.json() as any).error).toContain("working orders");
    expect(margin("PUT")).toEqual([]);
    expect((await put(cookie, { asset: "xyz:XYZ100", leverage: 20 })).status).toBe(200);
  });

  test("PUT needs a session", async () => {
    expect((await put("", { asset: "xyz:SP500", leverage: 20 })).status).toBe(401);
    expect(calls.length).toBe(0);
  });
});

describe("tournament assets (one registry)", () => {
  const margin = (m: string) => calls.filter((c) => c.method === m && c.url.includes("/margin-config/"));
  const putLev = (cookie: string, body: unknown) =>
    app.request("/api/leverage", { method: "PUT", headers: { ...JSON_H, cookie }, body: JSON.stringify(body) });

  test("the registry holds the five markets with their tournament limits", () => {
    expect(ASSET_LIST.map((a) => [a.id, a.label, a.szDecimals, a.maxLeverage, a.capNotional])).toEqual([
      ["xyz:SP500", "SP500", 3, 40, 1_000_000], ["xyz:XYZ100", "NASDAQ", 4, 40, 1_000_000], ["xyz:GOLD", "GOLD", 4, 20, 770_000],
      ["xyz:CL", "WTI", 3, 10, 1_000_000], ["xyz:BRENTOIL", "BRENT", 2, 10, 680_000],
    ]);
    expect(Math.max(...ASSET_LIST.map((a) => a.maxLeverage))).toBe(MAX_LEVERAGE);
  });

  test("quantity decimals are checked per asset", () => {
    expect(qtyError("xyz:BRENTOIL", 1.01)).toBeNull();
    expect(qtyError("xyz:BRENTOIL", 1.005)).toContain("at most 2 decimals");
    expect(qtyError("xyz:CL", 1.005)).toBeNull();
    expect(qtyError("xyz:CL", 1.0005)).toContain("at most 3 decimals");
    expect(qtyError("xyz:GOLD", 0.0001)).toBeNull();
    expect(qtyError("xyz:GOLD", 0.00015)).toContain("at most 4 decimals");
    expect(qtyError("xyz:GOLD", 0.00001)).toContain("at least one size tick (0.0001)");
    expect(qtyError("xyz:BRENTOIL", 0.004)).toContain("at least one size tick (0.01)");
    expect(qtyError("xyz:SP500", 0)).not.toBeNull();
    expect(qtyError("xyz:SP500", 1.0001)).not.toBeNull();
  });

  test("a bracket on each market goes through with that market's id, size and mid", async () => {
    const cookie = await login();
    const mids: Record<string, number> = { "xyz:SP500": 7000, "xyz:XYZ100": 27000, "xyz:GOLD": 4000, "xyz:CL": 60, "xyz:BRENTOIL": 64 };
    for (const id of ASSET_IDS) {
      calls = []; place = okPlace;
      const m = mids[id]!;
      const res = await post("/bracket", cookie, { asset: id, side: "long", quantity: 1, stop: m * 0.995, takeProfit: m * 1.02 });
      expect(res.status).toBe(200);
      expect(orderPosts()[0]!.body.orders.map((o: any) => o.asset)).toEqual([id, id, id]);
    }
  });

  test("a market entry is checked against that market's own mid, a bad quantity tick is rejected", async () => {
    const cookie = await login();
    expect((await post("/bracket", cookie, { asset: "xyz:CL", side: "short", quantity: 1, stop: 59, takeProfit: 55 })).status).toBe(400); // mid 60: short stop must be above
    expect((await post("/bracket", cookie, { asset: "xyz:BRENTOIL", side: "long", quantity: 1.005, stop: 60, takeProfit: 70 })).status).toBe(400);
    expect(orderPosts()).toEqual([]);
  });

  test("notional is capped per market (GOLD $770k) and by MAX_NOTIONAL", async () => {
    const cookie = await login();
    const over = await post("/bracket", cookie, { asset: "xyz:GOLD", side: "long", quantity: 200, stop: 3900, takeProfit: 4200 }); // 800k
    expect(over.status).toBe(400);
    expect((await over.json() as any).error).toContain("over the tournament cap 770000");
    expect((await post("/bracket", cookie, { asset: "xyz:GOLD", side: "long", quantity: 190, stop: 3900, takeProfit: 4200 })).status).toBe(200); // 760k
    expect((await post("/bracket", cookie, { asset: "xyz:BRENTOIL", side: "long", quantity: 10_700, stop: 60, takeProfit: 70 })).status).toBe(400); // 684.8k > BRENT's 680k
    expect((await post("/bracket", cookie, { asset: "xyz:BRENTOIL", side: "long", quantity: 10_600, stop: 60, takeProfit: 70 })).status).toBe(200); // 678.4k
  });

  test("the global MAX_NOTIONAL still applies on top of a market's cap", async () => {
    process.env.MAX_NOTIONAL = "100000";
    const res = await post("/bracket", await login(), { asset: "xyz:SP500", side: "long", quantity: 20, stop: 6900, takeProfit: 7200 }); // 140k
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toContain("MAX_NOTIONAL");
  });

  test("leverage max is per market: GOLD 20x, WTI and BRENT 10x, indices 40x", async () => {
    const cookie = await login();
    const status = async (asset: string, leverage: number) => (await putLev(cookie, { asset, leverage })).status;
    expect([await status("xyz:SP500", 40), await status("xyz:XYZ100", 40), await status("xyz:GOLD", 20), await status("xyz:CL", 10), await status("xyz:BRENTOIL", 10)]).toEqual([200, 200, 200, 200, 200]);
    const before = margin("PUT").length;
    expect([await status("xyz:GOLD", 21), await status("xyz:CL", 11), await status("xyz:BRENTOIL", 11), await status("xyz:SP500", 41)]).toEqual([400, 400, 400, 400]);
    expect(margin("PUT").length).toBe(before); // nothing above a market's cap reaches Propr
    const err = await (await putLev(cookie, { asset: "xyz:CL", leverage: 11 })).json() as any;
    expect(err.error).toContain("1 to 10 for WTI");
  });

  test("the agent's target is capped per market", () => {
    expect(ASSET_IDS.map((id) => targetFor(id, 40))).toEqual([40, 40, 20, 10, 10]);
    expect(ASSET_IDS.map((id) => targetFor(id, 15))).toEqual([15, 15, 15, 10, 10]);
    expect(ASSETS["xyz:GOLD"].label).toBe("GOLD");
  });

  test("state carries a mid for every market", async () => {
    const res = await app.request("/api/state", { headers: { cookie: await login() } });
    expect(Object.keys((await res.json() as any).mids)).toEqual([...ASSET_IDS]);
  });
});

describe("server-side bracket guards", () => {
  const sp = { asset: "xyz:SP500", side: "long", quantity: 1, entryPrice: 7000, stop: 6950, takeProfit: 7100 };
  /** Answer the margin-config GET of one asset differently. */
  const withMargin = (asset: string, cfg: { leverage: string; marginMode?: string }) => {
    const f = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => String(url).endsWith(`/margin-config/${asset}`) && (init?.method ?? "GET") === "GET"
      ? (calls.push({ url: String(url), method: "GET", headers: {}, body: undefined }), Response.json({ configId: "urn:prp-margin-config:X", asset, marginMode: "isolated", ...cfg }))
      : f(url, init)) as typeof fetch;
  };

  test("leverage above the market's maximum is refused, cross margin is refused", async () => {
    const cookie = await login();
    withMargin("xyz:CL", { leverage: "11" });
    const over = await post("/bracket", cookie, { asset: "xyz:CL", side: "long", quantity: 1, entryPrice: 60, stop: 59.8, takeProfit: 62 });
    expect(over.status).toBe(400);
    expect((await over.json() as any).error).toContain("WTI leverage is 11x, above its 10x maximum");
    withMargin("xyz:SP500", { leverage: "20", marginMode: "cross" });
    const cross = await post("/bracket", cookie, sp);
    expect((await cross.json() as any).error).toContain("only isolated margin");
    expect(orderPosts()).toEqual([]);
  });

  test("a stop too close to the liquidation price is refused for the web and TUI too", async () => {
    const res = await post("/bracket", await login(), { ...sp, stop: 6900 }); // 40x: liquidation 1.25% away, stop limit 1%
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toContain("too close to the estimated liquidation price 6912.50");
    expect(orderPosts()).toEqual([]);
    expect((await post("/bracket", await login(), { ...sp, stop: 6935 })).status).toBe(200);
  });

  test("the guard follows the market's own leverage", async () => {
    // GOLD at 1x (the mock's default) has 50% of room: a 5% stop is fine; at 20x it is not
    const body = { asset: "xyz:GOLD", side: "long", quantity: 1, entryPrice: 4000, stop: 3800, takeProfit: 4200 };
    expect((await post("/bracket", await login(), body)).status).toBe(200);
    withMargin("xyz:GOLD", { leverage: "20" });
    expect((await post("/bracket", await login(), body)).status).toBe(400);
  });

  test("the cap counts what is already open on the asset, and resting entries; reduce-only legs and other assets do not count", async () => {
    const cookie = await login();
    positions = [{ positionId: "p1", asset: "xyz:SP500", positionSide: "long", quantity: "140", entryPrice: "6900" }]; // 140 x mid 7000 = 980k
    const over = await post("/bracket", cookie, { ...sp, quantity: 4 }); // + 28k
    expect(over.status).toBe(400);
    expect((await over.json() as any).error).toContain("over the tournament cap 1000000");
    expect((await post("/bracket", cookie, { ...sp, quantity: 2 })).status).toBe(200); // 994k
    positions = [];
    working = [
      { orderId: "e1", asset: "xyz:GOLD", type: "limit", status: "open", quantity: "150", price: "4000", reduceOnly: false }, // 600k resting
      { orderId: "s1", asset: "xyz:GOLD", type: "stop_market", status: "open", quantity: "500", reduceOnly: true },
      { orderId: "o2", asset: "xyz:SP500", type: "limit", status: "open", quantity: "500", price: "7000", reduceOnly: false },
    ];
    const gold = { asset: "xyz:GOLD", side: "long", quantity: 50, entryPrice: 4000, stop: 3900, takeProfit: 4200 }; // +200k = 800k
    expect((await post("/bracket", cookie, gold)).status).toBe(400);
    expect((await post("/bracket", cookie, { ...gold, quantity: 40 })).status).toBe(200); // 760k
  });

  test("exposure and cap helpers", () => {
    const mids = { "xyz:SP500": 7000 };
    expect(exposureUsd("xyz:SP500", [{ asset: "xyz:SP500", quantity: "2", entryPrice: "6000" }, { asset: "xyz:GOLD", quantity: "9", entryPrice: "4000" }], [
      { asset: "xyz:SP500", type: "limit", quantity: "1", price: "7100" }, { asset: "xyz:SP500", type: "market", quantity: "1" },
      { asset: "xyz:SP500", type: "stop_market", quantity: "5" }, { asset: "xyz:SP500", type: "limit", quantity: "5", reduceOnly: true },
    ], mids)).toBe(14000 + 7100 + 7000);
    expect(exposureUsd("xyz:SP500", [{ asset: "xyz:SP500", quantity: "1", entryPrice: "6000" }], [], {})).toBe(6000); // no mid: entry price
    expect(capError("xyz:GOLD", 700_000, 70_000)).toBeNull();
    expect(capError("xyz:GOLD", 700_000, 70_001)).toContain("over the tournament cap 770000");
  });

  test("leverageGuardError: isolated, within the maximum, stop inside the buffer", () => {
    const ok = { asset: "xyz:GOLD" as const, side: "long" as const, ref: 4000, stop: 3925, leverage: 20, marginMode: "isolated" };
    expect(leverageGuardError(ok)).toBeNull();
    expect(leverageGuardError({ ...ok, marginMode: "cross" })).toContain("only isolated");
    expect(leverageGuardError({ ...ok, leverage: 21 })).toContain("above its 20x maximum");
    expect(leverageGuardError({ ...ok, stop: 3910 })).toContain("too close");
  });
});
