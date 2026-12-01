import { expect, test } from "bun:test";
import { accountEquity, freeMargin, realizedBalance } from "../src/account";

/** Propr's account object while two isolated positions are open (live, 2026-12-03 19:01Z). */
export const LIVE = {
  balance: "31833.76", isolatedPositionMargin: "17257.44", isolatedOrderMargin: "3962.50", totalUnrealizedPnl: "-306.15", marginBalance: "48785.05",
  availableBalance: "27871.25", totalInitialMargin: "21219.94",
};

test("equity is marginBalance, not the wallet balance that lost the isolated margin", () => {
  expect(accountEquity(LIVE)).toBe(48785.05);
  expect(accountEquity(LIVE)).not.toBe(Number(LIVE.balance));
  expect(freeMargin(LIVE)).toBe(27871.25);
  expect(realizedBalance(LIVE)).toBeCloseTo(49091.2, 2); // equity less unrealized P&L
});

test("without marginBalance the equity is wallet + position margin + unrealized (the order margin is NOT added back: it is in availableBalance, not outside the wallet)", () => {
  const { marginBalance: _, ...rest } = LIVE;
  expect(accountEquity(rest)).toBeCloseTo(48785.05, 2); // 31833.76 + 17257.44 - 306.15: the same as Propr's marginBalance
  expect(accountEquity({ balance: "50000" })).toBe(50000); // nothing open: the wallet is the account
  expect(accountEquity({ balance: "31833.76", crossPositionMargin: "1000", totalUnrealizedPnl: "-100" })).toBeCloseTo(32733.76, 2);
  expect(freeMargin({ balance: "100" })).toBe(100);
});
