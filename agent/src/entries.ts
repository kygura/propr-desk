import type { Position } from "../../client/src/index.js";

/** Assets whose position was seen open and is gone now, while it was last seen at a loss: treated as a stop-out (no quick re-entry). Pure. */
export function detectStopouts(before: Pick<Position, "asset" | "positionSide" | "unrealizedPnl" | "quantity">[], after: Pick<Position, "asset" | "positionSide">[]): string[] {
  const open = new Set(after.map((p) => `${p.asset} ${p.positionSide}`));
  return [...new Set(before.filter((p) => Number(p.quantity) > 0 && Number(p.unrealizedPnl) < 0 && !open.has(`${p.asset} ${p.positionSide}`)).map((p) => p.asset))];
}
