import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEDUPE_MS, ntfyTopic, positionAlert, PRIORITY, resetNotify, scrub, sendAlert, type Alert } from "./notify";

type Call = { url: string; init: RequestInit };
const rec = (status = 200) => {
  const calls: Call[] = [];
  const fetch = (async (url: string, init: RequestInit) => (calls.push({ url, init }), new Response("", { status }))) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
};
const alert: Alert = { title: "SP500 short opened", body: "qty 66.435 @ 7424.9, price 7410", priority: "high" };
beforeEach(resetNotify);

describe("sendAlert", () => {
  test("no topic: a no-op that never touches the network", async () => {
    const f = rec();
    expect(await sendAlert(alert, { topic: null, fetch: f.fetch })).toBe("off");
    expect(f.calls).toEqual([]);
  });
  test("posts the body to the topic with Title, Priority and Tags headers", async () => {
    const f = rec();
    expect(await sendAlert({ ...alert, tags: ["rotating_light", "x"] }, { topic: "my-topic", url: "https://ntfy.example", fetch: f.fetch, dry: false })).toBe("sent");
    expect(f.calls[0]!.url).toBe("https://ntfy.example/my-topic");
    expect(f.calls[0]!.init.body).toBe("qty 66.435 @ 7424.9, price 7410");
    expect(f.calls[0]!.init.headers).toEqual({ Title: "SP500 short opened", Priority: "4", Tags: "rotating_light,x" });
  });
  test("priority mapping: urgent 5, high 4, default 3", async () => {
    expect(PRIORITY).toEqual({ urgent: "5", high: "4", default: "3" });
    const f = rec();
    for (const [i, p] of (["urgent", "high", "default"] as const).entries()) await sendAlert({ ...alert, title: `t${i}`, priority: p }, { topic: "t", fetch: f.fetch, dry: false });
    expect(f.calls.map((c) => (c.init.headers as Record<string, string>).Priority)).toEqual(["5", "4", "3"]);
  });
  test("an identical title and body within 5 minutes is sent once; after 5 minutes again; a different body is a different alert", async () => {
    const f = rec(), d = { topic: "t", fetch: f.fetch, dry: false };
    expect(await sendAlert(alert, { ...d, now: 1000 })).toBe("sent");
    expect(await sendAlert(alert, { ...d, now: 1000 + DEDUPE_MS - 1 })).toBe("deduped");
    expect(await sendAlert({ ...alert, body: "other" }, { ...d, now: 2000 })).toBe("sent");
    expect(await sendAlert(alert, { ...d, now: 1000 + DEDUPE_MS })).toBe("sent");
    expect(f.calls).toHaveLength(3);
  });
  test("a dry run still sends, with [DRY] in the title", async () => {
    const f = rec();
    await sendAlert(alert, { topic: "t", fetch: f.fetch, dry: true });
    expect((f.calls[0]!.init.headers as Record<string, string>).Title).toBe("[DRY] SP500 short opened");
  });
  test("it never throws: a network error or an error status is just 'failed'", async () => {
    const boom = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(await sendAlert(alert, { topic: "t", fetch: boom, dry: false })).toBe("failed");
    expect(await sendAlert({ ...alert, body: "again" }, { topic: "t", fetch: rec(500).fetch, dry: false })).toBe("failed");
  });
});

describe("what the text may hold", () => {
  test("order ids, urns, URLs and key-like strings are cut, the facts stay", () => {
    const dirty = "cancel urn:prp-order:01JABCDEFGHJKMNPQRSTVWXYZ0 failed at https://api.propr.xyz/x orderId=abc123 position id: p-9 key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA; short 66.435 @ 7424.9 SL 7506.5 40x";
    const out = scrub(dirty);
    for (const bad of ["urn:", "prp-order", "https", "orderId", "abc123", "p-9", "sk-ant"]) expect(out).not.toContain(bad);
    expect(out).toContain("short 66.435 @ 7424.9 SL 7506.5 40x");
  });
  test("the body that is sent is scrubbed, and non-ASCII is kept out of the header", async () => {
    const f = rec();
    await sendAlert({ title: "BTC → up urn:prp-order:abc", body: "failed for urn:prp-order:01JABCDEFGHJKMNPQRSTVWXYZ0 qty 5", priority: "urgent" }, { topic: "t", fetch: f.fetch, dry: false });
    expect(String(f.calls[0]!.init.body)).not.toContain("urn:");
    const title = (f.calls[0]!.init.headers as Record<string, string>).Title!;
    expect(title).not.toContain("urn:");
    expect(/^[\x20-\x7e]*$/.test(title)).toBe(true);
  });
});

describe("topic", () => {
  test("NTFY_TOPIC first, else the trimmed ntfy_topic file in the state dir, else off", () => {
    const dir = mkdtempSync(join(tmpdir(), "ntfy-"));
    expect(ntfyTopic({ AGENT_STATE_DIR: dir })).toBeNull(); // no file
    writeFileSync(join(dir, "ntfy_topic"), "  from-file\n");
    expect(ntfyTopic({ AGENT_STATE_DIR: dir })).toBe("from-file");
    expect(ntfyTopic({ AGENT_STATE_DIR: dir, NTFY_TOPIC: "from-env" })).toBe("from-env");
    writeFileSync(join(dir, "ntfy_topic"), "\n");
    expect(ntfyTopic({ AGENT_STATE_DIR: dir })).toBeNull(); // empty file
  });
});

describe("positionAlert", () => {
  const pos = [{ asset: "xyz:SP500", positionSide: "short", entryPrice: "7424.9", unrealizedPnl: "-12.5" }];
  test("opened, closed and changed carry asset, side, qty, price and P&L, and nothing else", () => {
    const mids = { "xyz:SP500": 7430.25 };
    expect(positionAlert("position opened: xyz:SP500 short - -> 66.435", mids, pos, {})).toMatchObject({ priority: "high", title: "SP500 short opened", body: "qty 66.435 @ 7424.9, price 7430.25, uPnL -12.5" });
    expect(positionAlert("position closed: xyz:SP500 short 66.435 -> -", mids, [], { "xyz:SP500 short": 40.1 })).toMatchObject({ title: "SP500 short closed", body: "was qty 66.435, price 7430.25, last uPnL 40.1" });
    expect(positionAlert("position changed: xyz:SP500 short 66.435 -> 40", mids, pos, {})!.body).toContain("qty 66.435 -> 40");
    expect(positionAlert("SP500 +0.5% in 7m", mids, pos, {})).toBeNull();
    for (const w of ["position opened: xyz:SP500 short - -> 66.435"]) expect(JSON.stringify(positionAlert(w, mids, pos, {}))).not.toMatch(/urn:|orderId|positionId/);
  });
});
