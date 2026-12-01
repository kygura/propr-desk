// Positioning / flow for the decider, from the free Hyperliquid info API (HIP-3 dex "xyz"): funding, open interest vs price, mark-oracle premium, order book.
// Computed in code and rendered as a few terse lines per asset. Nothing here throws out of `block`: any failure shows as "flow: unavailable".
import { ASSET_IDS, labelOf } from "../../backend/src/assets.js";

const INFO = "https://api.hyperliquid.xyz/info";
const HOUR = 3_600_000;
const OI_WINDOWS_H = [1, 4] as const;
const PX_EPS = 0.05, OI_EPS = 0.3; // percent: a smaller move of price / open interest is "flat"
const FUNDING_EPS = 2e-6; // hourly rate: a smaller change of the 8h average vs the 16h before is "flat"
const BANDS = [0.25, 0.5]; // percent of mid for the book imbalance
const WALL_PCT = 0.5, NEAR_ORDER_PCT = 0.1;
const FUNDING_TTL_MS = 30 * 60_000; // funding is hourly: refetch the history at most this often
const KEEP_MS = 5 * HOUR; // the open interest ring

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;
export interface AssetCtx { mark: number; oracle: number; funding: number; oi: number; vol: number }
export interface Sample { t: number; oi: number; px: number }
export interface Lvl { px: number; sz: number }
export interface FundingStats { avg8: number; avg24: number; trend: "rising" | "falling" | "flat" | null }

const num = (v: unknown) => Number(v);
export const pctChange = (from: number, to: number) => ((to - from) / from) * 100;
export const premiumPct = (mark: number, oracle: number) => pctChange(oracle, mark);
export const annualPct = (hourly: number) => hourly * 8760 * 100;

/** Price direction x open-interest direction. Either one inside its flat band gives no label. */
export function oiLabel(pxPct: number, oiPct: number): string {
  if (Math.abs(pxPct) < PX_EPS || Math.abs(oiPct) < OI_EPS) return "no clear signal";
  return pxPct > 0 ? (oiPct > 0 ? "new longs" : "short covering") : oiPct > 0 ? "new shorts" : "long liquidation";
}

/** Hourly funding rates, oldest first: the mean of the last 8 and of all (up to 24), and the last 8 against the rest. */
export function fundingStats(rates: number[]): FundingStats | null {
  const r = rates.slice(-24).filter(Number.isFinite);
  if (!r.length) return null;
  const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
  const recent = r.slice(-8), prior = r.slice(0, -8);
  const d = prior.length >= 4 ? mean(recent) - mean(prior) : null;
  return { avg8: mean(recent), avg24: mean(r), trend: d === null ? null : d > FUNDING_EPS ? "rising" : d < -FUNDING_EPS ? "falling" : "flat" };
}

/** l2Book gives 20 levels per side: pick the finest nSigFigs (2-5) whose 20 buckets still reach 0.5% from the price. */
export function bookSigFigs(px: number): number {
  const e = Math.floor(Math.log10(px));
  for (let n = 5; n > 2; n--) if (20 * 10 ** (e - n + 1) >= px * 0.005) return n;
  return 2;
}

/** Notional resting within `pct` percent of the mid on one side; null when the book ends inside the band (the number would be a lie). */
export function depth(levels: Lvl[], mid: number, pct: number): number | null {
  const far = levels.at(-1);
  if (!far || (Math.abs(far.px - mid) / mid) * 100 < pct) return null;
  return levels.filter((l) => (Math.abs(l.px - mid) / mid) * 100 <= pct).reduce((s, l) => s + l.px * l.sz, 0);
}
/** (bid - ask) / (bid + ask) in percent: positive = bids stacked, negative = asks stacked. */
export const imbalance = (bid: number, ask: number): number | null => (bid + ask > 0 ? ((bid - ask) / (bid + ask)) * 100 : null);

/** The biggest level (by notional) within WALL_PCT of the mid. */
export function wall(levels: Lvl[], mid: number): { px: number; usd: number; distPct: number } | null {
  const best = levels.filter((l) => (Math.abs(l.px - mid) / mid) * 100 <= WALL_PCT).sort((a, b) => b.px * b.sz - a.px * a.sz)[0];
  return best ? { px: best.px, usd: best.px * best.sz, distPct: pctChange(mid, best.px) } : null;
}

const sp = (n: number, d = 2) => `${n >= 0 ? "+" : ""}${n.toFixed(d)}%`;
const usd = (n: number) => `$${n >= 1e9 ? (n / 1e9).toFixed(2) + "B" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(0) + "K" : n.toFixed(0)}`;
const px = (n: number) => (Math.abs(n) >= 1000 ? n.toFixed(1) : n.toFixed(2));

/** The book line: imbalance per band and the biggest wall per side, flagged when it sits on one of the agent's own order prices. */
export function renderBook(bids: Lvl[], asks: Lvl[], orderPxs: number[]): string {
  const bid0 = bids[0]?.px, ask0 = asks[0]?.px;
  if (!bid0 || !ask0) return "book empty";
  const mid = (bid0 + ask0) / 2;
  const bands = BANDS.map((p) => {
    const b = depth(bids, mid, p), a = depth(asks, mid, p), i = b === null || a === null ? null : imbalance(b, a);
    return i === null ? `${p}% n/a` : `${p}% bid ${usd(b!)} / ask ${usd(a!)} (${sp(i, 0)})`;
  });
  const walls = ([["bid", bids], ["ask", asks]] as const).flatMap(([name, lv]) => {
    const w = wall(lv, mid);
    if (!w) return [];
    const own = orderPxs.some((o) => (Math.abs(o - w.px) / w.px) * 100 <= NEAR_ORDER_PCT);
    return [`${name} wall ${px(w.px)} ${usd(w.usd)} (${sp(w.distPct)})${own ? " at your order" : ""}`];
  });
  return `book ${bands.join(", ")}${walls.length ? ` | ${walls.join(", ")}` : ""}`;
}

export interface AssetFlow {
  asset: string; ctx: AssetCtx; funding: FundingStats | null;
  /** Per window: open interest and price change against the ring, or null when the ring has no sample near that age. */
  oi: { h: number; oiPct: number; pxPct: number }[] | null;
  book: string | null;
}
/** Up to three terse lines for one asset. */
export function renderAsset(f: AssetFlow): string {
  const { ctx: c, funding: fs } = f;
  const fund = `funding ${sp(c.funding * 100, 4)}/h (${sp(annualPct(c.funding), 1)}/yr)${fs ? `, 8h avg ${sp(annualPct(fs.avg8), 1)}, 24h avg ${sp(annualPct(fs.avg24), 1)}/yr${fs.trend ? `, ${fs.trend}` : ""}` : ""}`;
  const oi = (f.oi ?? []).length
    ? f.oi!.map((w) => `${w.h}h ${sp(w.oiPct)} (px ${sp(w.pxPct)}: ${oiLabel(w.pxPct, w.oiPct)})`).join(" | ")
    : "change n/a (history building)";
  return [
    `FLOW ${labelOf(f.asset)}: ${fund} | mark-oracle ${sp(premiumPct(c.mark, c.oracle))}`,
    `  OI ${usd(c.oi * c.mark)} ${oi} | 24h vol ${usd(c.vol)}`,
    ...(f.book ? [`  ${f.book}`] : []),
  ].join("\n");
}

export interface FlowOpts {
  /** Assets that get an order book (positions and resting orders). */
  book: ReadonlySet<string>;
  /** Prices of the agent's own orders, to flag a wall that is one of them. */
  orderPxs?: number[];
}

/** Flow fetcher with its own open interest ring (Hyperliquid keeps no OI history) and a funding cache. `f` and `now` are injectable for tests. */
export function createFlow(f: FetchFn = fetch, now: () => number = Date.now) {
  const ring: Record<string, Sample[]> = {};
  const fundCache: Record<string, { at: number; rates: number[] }> = {};
  let lastSampleAt = -Infinity;

  const post = async (body: object, timeoutMs = 6_000) => {
    const res = await f(INFO, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`Hyperliquid ${(body as { type: string }).type} ${res.status}`);
    return res.json();
  };

  /** One metaAndAssetCtxs call for the whole dex; also appends to the ring (at most every 3 minutes). */
  async function load(): Promise<Record<string, AssetCtx>> {
    const [meta, ctxs] = (await post({ type: "metaAndAssetCtxs", dex: "xyz" })) as [{ universe: { name: string }[] }, Record<string, string>[]];
    const out: Record<string, AssetCtx> = {};
    meta.universe.forEach((u, i) => {
      const c = ctxs[i];
      if (!c || !(ASSET_IDS as readonly string[]).includes(u.name)) return;
      const v = { mark: num(c.markPx), oracle: num(c.oraclePx), funding: num(c.funding), oi: num(c.openInterest), vol: num(c.dayNtlVlm) };
      if (Object.values(v).every(Number.isFinite) && v.mark > 0 && v.oracle > 0) out[u.name] = v;
    });
    const t = now();
    if (t - lastSampleAt >= 3 * 60_000) {
      lastSampleAt = t;
      for (const [a, v] of Object.entries(out)) ring[a] = [...(ring[a] ?? []).filter((s) => t - s.t < KEEP_MS), { t, oi: v.oi, px: v.mark }];
    }
    return out;
  }

  /** Open interest and price change against the sample nearest each window's age (within 30% of it), or null without any. */
  const changes = (asset: string, c: AssetCtx) => {
    const t = now(), rows = ring[asset] ?? [];
    const out = OI_WINDOWS_H.flatMap((h) => {
      const want = t - h * HOUR;
      const s = rows.reduce<Sample | null>((best, r) => (best === null || Math.abs(r.t - want) < Math.abs(best.t - want) ? r : best), null);
      return s && Math.abs(s.t - want) <= 0.3 * h * HOUR && s.oi > 0 ? [{ h, oiPct: pctChange(s.oi, c.oi), pxPct: pctChange(s.px, c.mark) }] : [];
    });
    return out.length ? out : null;
  };

  async function funding(asset: string): Promise<FundingStats | null> {
    const hit = fundCache[asset], t = now();
    if (!hit || t - hit.at > FUNDING_TTL_MS) {
      const rows = (await post({ type: "fundingHistory", coin: asset, startTime: t - 24 * HOUR })) as { fundingRate: string }[];
      fundCache[asset] = { at: t, rates: rows.map((r) => num(r.fundingRate)) };
    }
    return fundingStats(fundCache[asset]!.rates);
  }

  async function book(asset: string, mark: number, orderPxs: number[]): Promise<string> {
    const r = (await post({ type: "l2Book", coin: asset, nSigFigs: bookSigFigs(mark) })) as { levels: { px: string; sz: string }[][] };
    const side = (i: number) => (r.levels[i] ?? []).map((l) => ({ px: num(l.px), sz: num(l.sz) }));
    return renderBook(side(0), side(1), orderPxs);
  }

  return {
    /** Record a sample for the OI ring (the poll loop calls this every few minutes so a tick finds history). Never throws. */
    async sample(): Promise<void> { if (now() - lastSampleAt < 4 * 60_000) return; try { await load(); } catch { /* the next call retries */ } },
    /** The flow lines for every asset, or "flow: unavailable". Never throws. */
    async block(o: FlowOpts): Promise<string> {
      try {
        const ctxs = await load();
        const assets = ASSET_IDS.filter((a) => ctxs[a]);
        if (!assets.length) return "flow: unavailable (no xyz markets in the reply)";
        const lines = await Promise.all(assets.map(async (a) => {
          const c = ctxs[a]!;
          const [fs, bk] = await Promise.all([
            funding(a).catch(() => null),
            o.book.has(a) ? book(a, c.mark, o.orderPxs ?? []).catch(() => "book n/a") : Promise.resolve(null),
          ]);
          return renderAsset({ asset: a, ctx: c, funding: fs, oi: changes(a, c), book: bk });
        }));
        return `Flow (Hyperliquid, code-computed; funding and OI changes are context, the book is shown for assets with a position or working order):\n${lines.join("\n")}`;
      } catch (e) {
        return `flow: unavailable (${String((e as Error).message).slice(0, 80)})`;
      }
    },
  };
}
