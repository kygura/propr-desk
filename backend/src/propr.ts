import { ulid } from "./ulid";

const BASE = "https://api.propr.xyz/v1";
export type Asset = "xyz:SP500" | "xyz:XYZ100";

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
  const res = await fetch(BASE + path, {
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
  const text = await res.text();
  if (!res.ok) throw new UpstreamError(res.status, `Propr ${res.status} ${method} ${path}: ${readable(text)}`);
  return text ? JSON.parse(text) : {};
}

/** Pull a human-readable message out of a Propr error body, else the raw text. */
function readable(text: string): string {
  try {
    const j = JSON.parse(text);
    const m = j.message ?? j.error?.message ?? j.error ?? j.detail;
    if (m) return typeof m === "string" ? m : JSON.stringify(m);
  } catch {}
  return text.slice(0, 500);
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
  return { "xyz:SP500": Number(d["xyz:SP500"]), "xyz:XYZ100": Number(d["xyz:XYZ100"]) };
}

export async function getAccount() {
  const a = await propr("GET", `/accounts/${accountId()}`);
  return {
    balance: a.balance,
    totalUnrealizedPnl: a.totalUnrealizedPnl,
    availableBalance: a.availableBalance,
    totalInitialMargin: a.totalInitialMargin,
  };
}

export async function getPositions() {
  const r = await propr("GET", `/accounts/${accountId()}/positions?status=open`);
  return (r.data as any[]).filter((p) => p.quantity !== "0");
}

export async function getWorkingOrders() {
  const r = await propr("GET", `/accounts/${accountId()}/orders?limit=50`);
  return (r.data as any[]).filter((o) => ["open", "pending", "partially_filled"].includes(o.status));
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
}

function order(s: OrderSpec) {
  return {
    accountId: accountId(),
    intentId: ulid(),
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

export function placeBracket(a: { asset: Asset; side: "long" | "short"; quantity: number; entryPrice?: number; stop: number; takeProfit: number }) {
  const [open, close] = a.side === "long" ? (["buy", "sell"] as const) : (["sell", "buy"] as const);
  const common = { asset: a.asset, positionSide: a.side, quantity: a.quantity } as const;
  const orders = [
    order({ ...common, type: a.entryPrice ? "limit" : "market", side: open, price: a.entryPrice }),
    order({ ...common, type: "stop_market", side: close, triggerPrice: a.stop, reduceOnly: true }),
    order({ ...common, type: "take_profit_market", side: close, triggerPrice: a.takeProfit, reduceOnly: true }),
  ];
  return propr("POST", `/accounts/${accountId()}/orders`, { orderGroupId: ulid(), orders });
}

export function placeReduce(a: {
  positionId: string; asset: Asset; positionSide: "long" | "short"; quantity: number;
  type: "market" | "stop_market" | "take_profit_market"; triggerPrice?: number;
}) {
  const o = order({
    type: a.type, asset: a.asset, positionSide: a.positionSide, quantity: a.quantity,
    side: a.positionSide === "long" ? "sell" : "buy",
    triggerPrice: a.triggerPrice, reduceOnly: true, positionId: a.positionId,
  });
  return propr("POST", `/accounts/${accountId()}/orders`, { orders: [o] });
}

export function cancelOrder(orderId: string) {
  return propr("POST", `/accounts/${accountId()}/orders/${orderId}/cancel`, {});
}
