import { afterEach, beforeEach, describe, expect, test } from "bun:test";

// Fake credentials: tests must never reach the real Propr account.
process.env.PROPR_API_KEY = "test-key";
process.env.PROPR_ACCOUNT_ID = "urn:prp-account:TEST";
process.env.APP_PASSWORD = "pw-for-tests";
process.env.SESSION_SECRET = "s".repeat(32);

import { app, bracketError, bracketSchema } from "../src/app";
import { notify } from "../src/notify";
import { ulid } from "../src/ulid";

const realFetch = globalThis.fetch;
let calls: { url: string; method: string; headers: Record<string, string>; body: any }[] = [];

beforeEach(() => {
  calls = [];
  for (const k of ["ROUTINE_ID", "ROUTINE_TOKEN", "GITHUB_TOKEN", "GITHUB_REPO", "GITHUB_ISSUE_NUMBER", "NOTION_TOKEN", "NOTION_PAGE_ID"]) delete process.env[k];
  // Any outbound call is recorded and answered with a canned response; nothing hits the network.
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined });
    if (u.includes("hyperliquid")) return Response.json({ "xyz:SP500": "7000", "xyz:XYZ100": "27000" });
    return Response.json({ data: [{ orderId: "urn:prp-order:FAKE" }] });
  }) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

async function login(): Promise<string> {
  const res = await app.request("/api/login", { method: "POST", body: JSON.stringify({ password: "pw-for-tests" }) });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}
const post = (path: string, cookie: string, body: unknown) =>
  app.request(`/api${path}`, { method: "POST", headers: { cookie }, body: JSON.stringify(body) });

describe("ulid", () => {
  test("26 Crockford chars, sortable by time", () => {
    const a = ulid(1_700_000_000_000);
    const b = ulid(1_700_000_000_001);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a.slice(0, 10) < b.slice(0, 10)).toBe(true);
    expect(ulid()).not.toBe(ulid());
  });
});

describe("bracket validation", () => {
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
    expect(calls.filter((c) => c.url.includes("propr.xyz")).length).toBe(0);
  });
  test("valid bracket posts one group of 3 orders with User-Agent", async () => {
    const cookie = await login();
    const res = await post("/bracket", cookie, { asset: "xyz:SP500", side: "long", quantity: 2, entryPrice: 7000, stop: 6950, takeProfit: 7100 });
    expect(res.status).toBe(200);
    const j: any = await res.json();
    expect(j.notify).toEqual({ routine: "skipped", github: "skipped", notion: "skipped" });
    const c = calls.find((x) => x.url.endsWith("/orders"))!;
    expect(c.headers["User-Agent"]).toBe("propr-desk/1.0");
    expect(c.body.orders.length).toBe(3);
    expect(c.body.orderGroupId).toMatch(/^[0-9A-Z]{26}$/);
    expect(c.body.orders.map((o: any) => [o.type, o.side, o.reduceOnly])).toEqual([
      ["limit", "buy", false], ["stop_market", "sell", true], ["take_profit_market", "sell", true],
    ]);
  });
});

describe("zod", () => {
  test("rejects unknown assets and non-positive sizes", () => {
    const ok = { asset: "xyz:SP500", side: "long", quantity: 1, stop: 1, takeProfit: 3 };
    expect(bracketSchema.safeParse(ok).success).toBe(true);
    expect(bracketSchema.safeParse({ ...ok, asset: "BTC" }).success).toBe(false);
    expect(bracketSchema.safeParse({ ...ok, quantity: 0 }).success).toBe(false);
  });
  test("reduce stop needs a trigger price (400 over HTTP)", async () => {
    const cookie = await login();
    const res = await post("/reduce", cookie, { positionId: "p1", asset: "xyz:SP500", positionSide: "long", quantity: 1, type: "stop_market" });
    expect(res.status).toBe(400);
  });
});

describe("auth", () => {
  test("protected routes return 401 without a cookie", async () => {
    for (const [m, p] of [["GET", "/api/state"], ["POST", "/api/bracket"], ["POST", "/api/reduce"], ["POST", "/api/cancel"]] as const) {
      expect((await app.request(p, { method: m })).status).toBe(401);
    }
    expect(calls.length).toBe(0);
  });
  test("forged cookie is rejected, wrong password is 401", async () => {
    expect((await app.request("/api/state", { headers: { cookie: "session=9999999999999.forged" } })).status).toBe(401);
    expect((await app.request("/api/login", { method: "POST", body: JSON.stringify({ password: "nope" }) })).status).toBe(401);
  });
  test("login sets an HttpOnly Secure SameSite=Strict cookie that unlocks /state", async () => {
    const res = await app.request("/api/login", { method: "POST", body: JSON.stringify({ password: "pw-for-tests" }) });
    const sc = res.headers.get("set-cookie")!;
    expect(sc).toMatch(/HttpOnly/i);
    expect(sc).toMatch(/Secure/i);
    expect(sc).toMatch(/SameSite=Strict/i);
    const state = await app.request("/api/state", { headers: { cookie: sc.split(";")[0]! } });
    expect(state.status).toBe(200);
  });
});

describe("notify", () => {
  const event = { action: "cancel" as const, summary: "CANCEL x", request: {}, orderIds: [], response: {} };
  test("skips both sinks when env is unset", async () => {
    expect(await notify(event)).toEqual({ routine: "skipped", github: "skipped", notion: "skipped" });
    expect(calls.length).toBe(0);
  });
  test("failures are reported, never thrown", async () => {
    process.env.ROUTINE_ID = "r"; process.env.ROUTINE_TOKEN = "t";
    process.env.GITHUB_TOKEN = "g"; process.env.GITHUB_REPO = "o/r"; process.env.GITHUB_ISSUE_NUMBER = "1";
    process.env.NOTION_TOKEN = "n"; process.env.NOTION_PAGE_ID = "page-id";
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    expect(await notify(event)).toEqual({ routine: "error", github: "error", notion: "error" });
  });
  test("both sinks fire with the right shape", async () => {
    process.env.ROUTINE_ID = "r"; process.env.ROUTINE_TOKEN = "t";
    process.env.GITHUB_TOKEN = "g"; process.env.GITHUB_REPO = "o/r"; process.env.GITHUB_ISSUE_NUMBER = "7";
    process.env.NOTION_TOKEN = "n"; process.env.NOTION_PAGE_ID = "page-id";
    expect(await notify(event)).toEqual({ routine: "ok", github: "ok", notion: "ok" });
    const r = calls.find((c) => c.url.includes("routines"))!;
    expect(r.headers["anthropic-beta"]).toBe("experimental-cc-routine-2026-04-01");
    expect(r.body.text).toContain("CANCEL x");
    const g = calls.find((c) => c.url === "https://api.github.com/repos/o/r/issues/7/comments")!;
    expect(g.body.body).toContain("```json");
    const n = calls.find((c) => c.url === "https://api.notion.com/v1/blocks/page-id/children")!;
    expect(n.method).toBe("PATCH");
    expect(n.headers["Notion-Version"]).toBe("2022-06-28");
    expect(n.body.children[0].type).toBe("bulleted_list_item");
  });
});
