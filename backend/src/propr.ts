import { deriveUlid, ulid } from "./ulid.js";

import { ASSET_IDS, type AssetId } from "./assets.js";
import { parseProprLimit } from "./limits.js";
const BASE = "https://api.propr.xyz/v1";
export type Asset = AssetId;
export const STATE_UNKNOWN = "Order state unknown - check working orders before retrying";

/** Readable upstream failure; `status` is the upstream HTTP status. */
export class UpstreamError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function accountId(): string {
  const id = process.env.PROPR_ACCOUNT_ID;
  if (!id || !/^[A-Za-z0-9:_-]+$/.test(id)) throw new Error("PROPR_ACCOUNT_ID is missing or invalid");
  return id;
}

async function propr(method: string, path: string, body?: unknown): Promise<any> {
  const key = process.env.PROPR_API_KEY;
  if (!key) throw new Error("PROPR_API_KEY is not set");
  let res: Response, text: string;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: {
        "X-API-Key": key,
        "Content-Type": "application/json",
        // Cloudflare rejects requests without a User-Agent (error 1010).
        "User-Agent": "propr-desk/1.0",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    text = await res.text();
  } catch {
    // A write that timed out or dropped may still have been accepted upstream.
    throw new UpstreamError(504, method === "GET" ? "Propr request failed or timed out" : STATE_UNKNOWN);
  }
  if (!res.ok) throw new UpstreamError(res.status, `Propr ${res.status}: ${readable(text)}`);
  return text ? JSON.parse(text) : {};
}

/** Short Propr error code/message, truncated; never includes headers. */
function readable(text: string): string {
  let msg = text;
  try {
    const j = JSON.parse(text);
    const code = j.code ?? j.error?.code;
    const m = j.message ?? j.error?.message ?? j.detail ?? (typeof j.error === "string" ? j.error : undefined);
    msg = [code, m].filter(Boolean).join(" ") || text;
  } catch {}
  return msg.slice(0, 200);
}

export async function getMids(): Promise<Record<string, number>> {
  const res = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "allMids", dex: "xyz" }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new UpstreamError(res.status, `Hyperliquid mids ${res.status}`);
  const d = (await res.json()) as Record<string, string>;
  return Object.fromEntries(ASSET_IDS.map((a) => [a, Number(d[a])])) as Record<Asset, number>;
}

const COMPETITION = "1m-max-trading-tournament";
/** One leaderboard row, numbers parsed; userId (an urn) is dropped on purpose. */
export interface Standing { rank: number; username: string; realizedPnl: number; unrealizedPnl: number; equity: number; marginUsed: number }
export interface Leaderboard { total: number; snapshotAt: string; rows: Standing[]; me: Standing | null }
const standing = (r: any): Standing | null => {
  const s: Standing = { rank: Number(r.rank), username: String(r.username ?? "?").slice(0, 40), realizedPnl: Number(r.realizedPnl), unrealizedPnl: Number(r.unrealizedPnl), equity: Number(r.equity), marginUsed: Number(r.marginUsed) };
  // A garbled number must drop the row, never become a silent +$0 the agent reads as the prize line.
  return [s.rank, s.realizedPnl, s.unrealizedPnl, s.equity, s.marginUsed].every(Number.isFinite) ? s : null;
};

/** The competition's top 60 by realized P&L plus our own row (read-only GETs). */
export async function getLeaderboard(): Promise<Leaderboard> {
  const [board, me] = await Promise.all([
    propr("GET", `/leaderboard/competitions/${COMPETITION}?limit=60&offset=0`),
    propr("GET", `/leaderboard/competitions/${COMPETITION}/me`),
  ]);
  const rows = (Array.isArray(board.data) ? board.data : []).map(standing).filter((r: Standing | null): r is Standing => r !== null);
  const mine = Array.isArray(me.data) && me.data[0] ? standing(me.data[0]) : null;
  return { total: Number(board.total) || rows.length, snapshotAt: String(board.snapshotAt ?? ""), rows, me: mine };
}

export async function getAccount() {
  const a = await propr("GET", `/accounts/${accountId()}`);
  return {
    balance: a.balance, // the wallet AFTER isolated margin moved out: not the account's size (see account.ts)
    totalUnrealizedPnl: a.totalUnrealizedPnl,
    availableBalance: a.availableBalance,
    totalInitialMargin: a.totalInitialMargin,
    marginBalance: a.marginBalance, // equity
    isolatedPositionMargin: a.isolatedPositionMargin,
    isolatedOrderMargin: a.isolatedOrderMargin,
    crossPositionMargin: a.crossPositionMargin,
    crossOrderMargin: a.crossOrderMargin,
  };
}

export async function getPositions() {
  const r = await propr("GET", `/accounts/${accountId()}/positions?status=open`);
  return (r.data as any[]).filter((p) => p.quantity !== "0");
}

/** Working orders, queried per status (and paged) so a long order history can't hide stops. */
export async function getWorkingOrders(): Promise<any[]> {
  const limit = 100;
  const byStatus = await Promise.all(
    ["open", "pending", "partially_filled"].map(async (status) => {
      const rows: any[] = [];
      for (let offset = 0; offset < 1000; offset += limit) {
        const r = await propr("GET", `/accounts/${accountId()}/orders?status=${status}&limit=${limit}&offset=${offset}`);
        rows.push(...r.data);
        if (r.data.length < limit) break;
      }
      return rows;
    }),
  );
  return [...new Map(byStatus.flat().map((o) => [o.orderId, o])).values()];
}

/** JS numbers to plain decimal strings (String(1e-7) would be "1e-7"). */
const str = (n: number) => (/e/i.test(String(n)) ? n.toFixed(12).replace(/0+$/, "") : String(n));

interface OrderSpec {
  type: "market" | "limit" | "stop_market" | "take_profit_market";
  asset: Asset;
  side: "buy" | "sell";
  positionSide: "long" | "short";
  quantity: number;
  price?: number;
  triggerPrice?: number;
  reduceOnly?: boolean;
  positionId?: string;
  intentId?: string;
}

function order(s: OrderSpec) {
  return {
    accountId: accountId(),
    intentId: s.intentId ?? ulid(),
    exchange: "hyperliquid",
    productType: "perp",
    timeInForce: "GTC",
    asset: s.asset,
    base: s.asset.split(":")[1],
    quote: "USDC",
    type: s.type,
    side: s.side,
    positionSide: s.positionSide,
    quantity: str(s.quantity),
    ...(s.price !== undefined && { price: str(s.price) }),
    ...(s.triggerPrice !== undefined && { triggerPrice: str(s.triggerPrice) }),
    reduceOnly: s.reduceOnly ?? false,
    closePosition: false,
    ...(s.positionId && { positionId: s.positionId }),
  };
}

export function placeBracket(a: { asset: Asset; side: "long" | "short"; quantity: number; entryPrice?: number; stop: number; takeProfit: number }, clientId?: string) {
  const [open, close] = a.side === "long" ? (["buy", "sell"] as const) : (["sell", "buy"] as const);
  const common = { asset: a.asset, positionSide: a.side, quantity: a.quantity } as const;
  // With a clientId, every id is derived from it so a retried request is the same request upstream.
  const id = (i: number) => (clientId ? deriveUlid(clientId, i) : undefined);
  const orders = [
    order({ ...common, type: a.entryPrice ? "limit" : "market", side: open, price: a.entryPrice, intentId: id(0) }),
    order({ ...common, type: "stop_market", side: close, triggerPrice: a.stop, reduceOnly: true, intentId: id(1) }),
    order({ ...common, type: "take_profit_market", side: close, triggerPrice: a.takeProfit, reduceOnly: true, intentId: id(2) }),
  ];
  return propr("POST", `/accounts/${accountId()}/orders`, { orderGroupId: clientId ?? ulid(), orders });
}

export function placeReduce(a: {
  positionId: string; asset: Asset; positionSide: "long" | "short"; quantity: number;
  type: "market" | "stop_market" | "take_profit_market"; triggerPrice?: number;
}, clientId?: string) {
  const o = order({
    type: a.type, asset: a.asset, positionSide: a.positionSide, quantity: a.quantity,
    side: a.positionSide === "long" ? "sell" : "buy",
    triggerPrice: a.triggerPrice, reduceOnly: true, positionId: a.positionId, intentId: clientId,
  });
  return propr("POST", `/accounts/${accountId()}/orders`, { orders: [o] });
}

export function cancelOrder(orderId: string) {
  return propr("POST", `/accounts/${accountId()}/orders/${orderId}/cancel`, {});
}

/** Per-asset margin config: Propr keeps leverage and margin mode here; `configId` is what an update needs. */
export async function getMarginConfig(asset: Asset) {
  const c = await propr("GET", `/accounts/${accountId()}/margin-config/${asset}`);
  return { configId: String(c.configId), asset, leverage: Number(c.leverage), marginMode: String(c.marginMode) };
}

/** Always isolated: a cross position would put the whole account behind one trade. */
export function setMarginConfig(configId: string, asset: Asset, leverage: number) {
  return propr("PUT", `/accounts/${accountId()}/margin-config/${configId}`, { exchange: "hyperliquid", asset, marginMode: "isolated", leverage });
}

const LIMITS_TTL_MS = 10 * 60_000, LIMITS_RETRY_MS = 60_000;
let limits: { at: number; ok: boolean; json: Promise<unknown> } | null = null; // the promise is cached, so concurrent callers share one fetch
export const resetLimitsCache = () => { limits = null; };

/** Propr's public effective leverage limits, cached 10 min (a failure is remembered for 1 min). Advisory only: null when unavailable. */
export async function getProprLimit(asset: Asset): Promise<number | null> {
  if (!limits || Date.now() - limits.at > (limits.ok ? LIMITS_TTL_MS : LIMITS_RETRY_MS)) {
    const entry = { at: Date.now(), ok: false, json: null as unknown as Promise<unknown> };
    entry.json = fetch(`${BASE}/leverage-limits/effective`, { headers: { "User-Agent": "propr-desk/1.0" }, signal: AbortSignal.timeout(5_000) })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
      .then((j) => { entry.ok = j !== null; return j; });
    limits = entry;
  }
  return parseProprLimit(await limits.json, asset);
}
