# Propr competition playbook (ends ~2026-12-07)

Account: urn:prp-account:KAdpEvoq2pka ($50K start). Ranking = realized P&L. Tools: get_state, get_candles, open_bracket, reduce_position, move_stop, close_position, cancel_order, update_thesis, write_journal.

Markets (all five are tradable): SP500 and NASDAQ (xyz:XYZ100) up to 40x, GOLD 20x, WTI (xyz:CL) and BRENT (xyz:BRENTOIL) 10x. The levels below are only for the two indices; build GOLD and oil setups from candles and news.

## Thesis
Bearish swing. Nov 12-20 selloff (SP500 7650->6888, NDX 28586->24926); current bounce is a retracement into
the breakdown shelf / 61.8-78.6% fib. Sell the retest, target the swing low.

## Levels
| | SP500 | XYZ100 |
|-|-|-|
| Swing high (Nov 11-12) | 7650 | 28586 |
| 78.6% | 7487 | 27803 |
| Breakdown shelf | 7398-7437 | 27350-27530 |
| 61.8% | 7359 | 27188 |
| 50% | 7269 | 26756 |
| Swing low (Nov 20) | 6888 | 24926 |

## Live setups (placed 2026-12-01)
- SP500 short limit 7424.9, SL 7506.5, TP 6900, qty 66.435, 40x isolated (liq ~ +1.5%)
- XYZ100 short limit 27480, SL 27830, TP 25100, qty 15.7, 25x isolated (liq ~ +2.3%)
Risk ~ $5.4K + $5.5K; reward ~ $35K + $37K.

## Rules each check
1. Run status. If a position filled, confirm SL/TP attached; once price is 1R in profit, move SL to breakeven.
2. At 50% retracement (SP 7269 / NDX 26756) take partial (1/3) to bank realized P&L; trail SL above last 1h swing high.
3. If thesis invalidated (both SLs hit / daily close above 78.6%), flip: long on retest of 7487 / 27803 with SL below shelf.
4. Unfilled entries for 48h+ and price drifting lower without filling: re-evaluate and re-place a limit at the next level. Opening orders are always limits at a level (market is for closing only).
5. Never sell without reduceOnly when closing. Keep total isolated margin < 80% of balance.
6. Final day (Dec 6-7): close everything before end to realize P&L.
