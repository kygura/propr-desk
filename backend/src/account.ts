// The account's size, in one place. Plain data (no zod, no I/O) so the backend, client, agent, web and TUI can all import it.
//
// Propr's `balance` is the WALLET after isolated margin moved out of it: it shrinks by the margin of every open position, so it is NOT the size of the account.
// `marginBalance` is the equity (wallet + isolated position margin + unrealized P&L); `availableBalance` is the free margin (wallet less the margin reserved for resting orders).

type N = string | number | null | undefined;
export interface AccountLike {
  balance: N; totalUnrealizedPnl?: N; availableBalance?: N; totalInitialMargin?: N;
  marginBalance?: N; isolatedPositionMargin?: N; isolatedOrderMargin?: N; crossPositionMargin?: N; crossOrderMargin?: N;
}
const num = (v: N): number | null => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * The account's equity: Propr's marginBalance. Without it: the wallet plus the margin sitting in open positions plus unrealized P&L. Resting-order margin is NOT added back: it is
 * carved out of availableBalance, not out of the wallet (live: 31833.76 + 17257.44 - 306.15 = 48785.05 = marginBalance, with 3962.50 of order margin on top that is not in it).
 */
export function accountEquity(a: AccountLike): number {
  const m = num(a.marginBalance);
  if (m !== null) return m;
  return (num(a.balance) ?? 0) + (num(a.isolatedPositionMargin) ?? 0) + (num(a.crossPositionMargin) ?? 0) + (num(a.totalUnrealizedPnl) ?? 0);
}

/** The free margin: Propr's availableBalance, else the wallet. */
export const freeMargin = (a: AccountLike): number => num(a.availableBalance) ?? num(a.balance) ?? 0;

/** Equity less unrealized P&L: what the account would be if every position closed at its entry. */
export const realizedBalance = (a: AccountLike): number => accountEquity(a) - (num(a.totalUnrealizedPnl) ?? 0);
