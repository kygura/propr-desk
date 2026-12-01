import { expect, test } from "bun:test";
import { annualPct, bookSigFigs, createFlow, depth, fundingStats, imbalance, oiLabel, premiumPct, renderAsset, renderBook, wall } from "./flow";

test("OI x price labels, and flat moves give no signal", () => {
  expect(oiLabel(0.5, 1)).toBe("new longs");
  expect(oiLabel(0.5, -1)).toBe("short covering");
  expect(oiLabel(-0.5, 1)).toBe("new shorts");
  expect(oiLabel(-0.5, -1)).toBe("long liquidation");
  expect(oiLabel(0.01, 5)).toBe("no clear signal");
  expect(oiLabel(0.5, 0.1)).toBe("no clear signal");
});

test("premium percent and annualized funding", () => {
  expect(premiumPct(27552, 27556)).toBeCloseTo(-0.01452, 4);
  expect(premiumPct(101, 100)).toBeCloseTo(1, 10);
  expect(annualPct(0.00000625)).toBeCloseTo(5.475, 3);
});

test("funding trend: last 8h against the 16h before, flat inside the band, null without enough history", () => {
  expect(fundingStats([...Array(16).fill(0), ...Array(8).fill(0.00001)])).toMatchObject({ trend: "rising", avg8: 0.00001 });
  expect(fundingStats([...Array(16).fill(0.00001), ...Array(8).fill(0)])?.trend).toBe("falling");
  expect(fundingStats(Array(24).fill(0.00000625))?.trend).toBe("flat");
  expect(fundingStats([0.00001, 0.00002])?.trend).toBeNull();
  expect(fundingStats([])).toBeNull();
});

test("book depth, imbalance and walls", () => {
  const bids = [{ px: 100, sz: 10 }, { px: 99.8, sz: 30 }, { px: 99.4, sz: 5 }];
  const asks = [{ px: 100.2, sz: 5 }, { px: 100.4, sz: 5 }, { px: 100.7, sz: 50 }];
  const mid = 100.1;
  expect(depth(bids, mid, 0.25)).toBeCloseTo(100 * 10, 6); // 99.8 is 0.3% from the mid: outside
  expect(depth(bids, mid, 0.5)).toBeCloseTo(100 * 10 + 99.8 * 30, 6);
  expect(depth(asks, mid, 0.5)).toBeCloseTo(100.2 * 5 + 100.4 * 5, 6);
  expect(depth(asks, mid, 0.9)).toBeNull(); // the book ends inside the band
  expect(imbalance(300, 100)).toBe(50);
  expect(imbalance(100, 300)).toBe(-50);
  expect(imbalance(0, 0)).toBeNull();
  expect(wall(bids, mid)).toMatchObject({ px: 99.8 });
});

test("l2Book aggregation reaches 0.5% from the price", () => {
  for (const p of [27550, 7409, 3619, 86.18, 94.48]) {
    const n = bookSigFigs(p), bucket = 10 ** (Math.floor(Math.log10(p)) - n + 1);
    expect(20 * bucket).toBeGreaterThanOrEqual(p * 0.005);
    expect(bucket).toBeLessThanOrEqual(p * 0.0015);
  }
});

test("render: terse lines, book flagged at the agent's own order", () => {
  const bids = Array.from({ length: 20 }, (_, i) => ({ px: 27550 - i * 10, sz: 1 }));
  const asks = Array.from({ length: 20 }, (_, i) => ({ px: 27560 + i * 10, sz: i === 5 ? 20 : 1 }));
  const book = renderBook(bids, asks, [27610]);
  expect(book).toContain("ask wall 27610.0");
  expect(book).toContain("at your order");
  expect(book).toContain("0.25%");
  const out = renderAsset({ asset: "xyz:XYZ100", ctx: { mark: 27552, oracle: 27556, funding: 0.00000625, oi: 11759, vol: 409e6 }, funding: { avg8: 0.00001, avg24: 0.000005, trend: "rising" },
    oi: [{ h: 1, oiPct: 1.2, pxPct: 0.4 }], book });
  expect(out.split("\n")).toHaveLength(3);
  expect(out).toContain("FLOW NASDAQ: funding +0.0006%/h (+5.5%/yr)");
  expect(out).toContain("rising");
  expect(out).toContain("mark-oracle -0.01%");
  expect(out).toContain("1h +1.20% (px +0.40%: new longs)");
  expect(renderAsset({ asset: "xyz:GOLD", ctx: { mark: 1, oracle: 1, funding: 0, oi: 1, vol: 1 }, funding: null, oi: null, book: null })).toContain("history building");
});

const ctxReply = (oi: string, mark: string) => [
  { universe: [{ name: "xyz:XYZ100" }, { name: "xyz:TSLA" }] },
  [{ funding: "0.00000625", openInterest: oi, dayNtlVlm: "409000000", markPx: mark, oraclePx: "27556.0" }, { funding: "0", openInterest: "1", dayNtlVlm: "1", markPx: "1", oraclePx: "1" }],
];
const bookReply = { levels: [Array.from({ length: 20 }, (_, i) => ({ px: String(27550 - i * 10), sz: "1" })), Array.from({ length: 20 }, (_, i) => ({ px: String(27560 + i * 10), sz: "1" }))] };
const histReply = Array.from({ length: 24 }, () => ({ fundingRate: "0.00000625" }));
const fakeFetch = (log: string[] = [], oi = () => "11759", mark = () => "27552.0") => (async (_u: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as { type: string };
  log.push(body.type);
  const data = body.type === "metaAndAssetCtxs" ? ctxReply(oi(), mark()) : body.type === "l2Book" ? bookReply : histReply;
  return new Response(JSON.stringify(data));
}) as never;

test("block: only xyz assets of the tournament, book only where asked, OI change from the ring", async () => {
  let t = 1_000_000_000_000, oi = "10000", mark = "27500.0";
  const log: string[] = [];
  const flow = createFlow(fakeFetch(log, () => oi, () => mark), () => t);
  await flow.sample();
  t += 3_600_000; oi = "10500"; mark = "27600.0"; // an hour later: OI +5%, price +0.36%
  const out = await flow.block({ book: new Set(["xyz:XYZ100"]) });
  expect(out).toContain("FLOW NASDAQ");
  expect(out).not.toContain("TSLA");
  expect(out).toContain("1h +5.00% (px +0.36%: new longs)");
  expect(out).toContain("book 0.25%");
  expect(log.filter((l) => l === "l2Book")).toHaveLength(1);
  expect(log.filter((l) => l === "fundingHistory")).toHaveLength(1);
  await flow.block({ book: new Set() }); // funding is cached
  expect(log.filter((l) => l === "fundingHistory")).toHaveLength(1);
});

test("sample is throttled to one call per 4 minutes", async () => {
  let t = 5_000_000_000_000;
  const log: string[] = [];
  const flow = createFlow(fakeFetch(log), () => t);
  await flow.sample(); await flow.sample();
  t += 5 * 60_000; await flow.sample();
  expect(log).toHaveLength(2);
});

test("unavailable fallbacks: HTTP error and network failure never throw; a failed book or history degrades one piece", async () => {
  const down = createFlow((async () => new Response("no", { status: 500 })) as never);
  expect(await down.block({ book: new Set() })).toMatch(/^flow: unavailable \(Hyperliquid metaAndAssetCtxs 500\)/);
  await down.sample(); // must not throw either
  const dead = createFlow((async () => { throw new Error("offline"); }) as never);
  expect(await dead.block({ book: new Set(["xyz:XYZ100"]) })).toBe("flow: unavailable (offline)");
  const partial = createFlow((async (_u: string, init: RequestInit) => {
    const type = (JSON.parse(String(init.body)) as { type: string }).type;
    return type === "metaAndAssetCtxs" ? new Response(JSON.stringify(ctxReply("1", "27552"))) : new Response("x", { status: 500 });
  }) as never);
  const out = await partial.block({ book: new Set(["xyz:XYZ100"]) });
  expect(out).toContain("FLOW NASDAQ");
  expect(out).toContain("book n/a");
  expect(out).not.toContain("24h avg");
  const empty = createFlow((async () => new Response(JSON.stringify([{ universe: [] }, []]))) as never);
  expect(await empty.block({ book: new Set() })).toContain("flow: unavailable");
});
