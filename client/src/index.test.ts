import { afterEach, beforeEach, expect, test } from "bun:test";
import { createClient } from "./index";

const realFetch = globalThis.fetch;
type Call = { path: string; cookie?: string; body: any };
let calls: Call[];
let session: number; // which cookie the fake server currently accepts
let handlers: Record<string, (call: Call) => Response>;

const cookieFor = (n: number) => `__Host-session=s${n}`;
const ok = (body: object = { ok: true }) => Response.json(body);

beforeEach(() => {
  calls = [];
  session = 1;
  handlers = {};
  // Every request is answered here; nothing reaches the network.
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const path = new URL(String(url)).pathname.replace(/^\/api/, "");
    const call: Call = { path, cookie: init.headers?.Cookie, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    if (path === "/login") {
      if (call.body.password !== "pw") return Response.json({ error: "Wrong password" }, { status: 401 });
      return new Response('{"ok":true}', { headers: { "content-type": "application/json", "set-cookie": `${cookieFor(session)}; Path=/; Secure; HttpOnly` } });
    }
    if (call.cookie !== cookieFor(session)) return Response.json({ error: "Unauthorized" }, { status: 401 });
    return (handlers[path] ?? (() => ok()))(call);
  }) as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const mk = (password = "pw") => createClient({ baseUrl: "https://desk.test/", password });
const bracket = { asset: "xyz:SP500", side: "long", quantity: 1, stop: 6900, takeProfit: 7100 } as const;
const logins = () => calls.filter((c) => c.path === "/login").length;

test("logs in once, then sends the session cookie", async () => {
  const c = mk();
  await c.state();
  await c.state();
  expect(logins()).toBe(1);
  expect(calls.filter((x) => x.path === "/state").every((x) => x.cookie === cookieFor(1))).toBe(true);
});

test("re-logs in once on 401 and retries the call", async () => {
  const c = mk();
  await c.state();
  session = 2; // server drops the old session
  await c.state();
  expect(logins()).toBe(2);
  expect(calls.at(-1)).toMatchObject({ path: "/state", cookie: cookieFor(2) });
});

test("a retried mutation reuses its clientId", async () => {
  const c = mk();
  await c.state();
  session = 2;
  await c.bracket(bracket);
  const posts = calls.filter((x) => x.path === "/bracket");
  expect(posts).toHaveLength(2); // 401, then the retry after re-login
  expect(posts[0]!.body.clientId).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
  expect(posts[1]!.body.clientId).toBe(posts[0]!.body.clientId);
});

test("same call after a failure keeps its clientId; a changed call or a success gets a new one", async () => {
  const c = mk();
  let fail = true;
  handlers["/bracket"] = () => (fail ? Response.json({ error: "boom" }, { status: 502 }) : ok());
  await expect(c.bracket(bracket)).rejects.toThrow("boom");
  fail = false;
  await c.bracket(bracket);
  await c.bracket(bracket);
  await c.bracket({ ...bracket, stop: 6800 });
  const ids = calls.filter((x) => x.path === "/bracket").map((x) => x.body.clientId);
  expect(ids[1]).toBe(ids[0]!);
  expect(new Set(ids).size).toBe(3);
});

test("surfaces server error messages", async () => {
  handlers["/close"] = () => Response.json({ error: "quantity: nope" }, { status: 400 });
  await expect(mk().close({ positionId: "p", asset: "xyz:SP500", positionSide: "long", quantity: 1 })).rejects.toThrow("quantity: nope");
  await expect(mk("bad").state()).rejects.toThrow("Wrong password");
});

test("concurrent 401s trigger a single re-login", async () => {
  const c = mk();
  await c.state();
  session = 2;
  await Promise.all([c.state(), c.state(), c.state()]);
  expect(logins()).toBe(2);
});
