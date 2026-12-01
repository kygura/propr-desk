export interface Position { positionId: string; asset: string; positionSide: "long" | "short"; quantity: string; entryPrice: string; liquidationPrice?: string; unrealizedPnl: string }
export interface Order { orderId: string; type: string; side: string; positionSide: string; status: string; asset: string; quantity: string; price?: string; triggerPrice?: string; reduceOnly?: boolean; orderGroupId?: string | null; createdAt?: string }
/** `proprLimit` is Propr's advisory max (null when unknown); only our own `max` is enforced. */
export interface LeverageInfo { asset: string; leverage: number; max: number; marginMode: string; proprLimit: number | null }
/** One asset's entry from GET /leverage: its failure does not hide the other asset. */
export type LeverageEntry = LeverageInfo | { asset: string; error: string };
export const leverageOk = (e: LeverageEntry): e is LeverageInfo => !("error" in e);
export interface State {
  /** `balance` is the wallet after isolated margin moved out; `marginBalance` is the equity (see backend/src/account.ts). */
  account: { balance: string; totalUnrealizedPnl: string; availableBalance: string; totalInitialMargin: string; marginBalance?: string; isolatedPositionMargin?: string; isolatedOrderMargin?: string; crossPositionMargin?: string; crossOrderMargin?: string };
  positions: Position[];
  orders: Order[];
  mids: Record<string, number>;
}
export interface MutationResult {
  ok: true; orderIds: string[]; notify: "queued";
  cancelled?: string[]; failed?: { orderId: string; error: string }[]; warning?: string;
  /** A leverage change: what Propr reports afterwards, with each position's liquidation price. */
  leverage?: number; marginMode?: string; positions?: { positionId: string; positionSide: string; quantity: string; entryPrice: string; liquidationPrice: string | null }[];
}

export class Unauthorized extends Error {}

export async function api<T>(path: string, body?: unknown, method?: string): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/login") throw new Unauthorized();
  if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
  return j as T;
}
