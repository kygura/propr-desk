import { ASSETS, isAsset } from "../../backend/src/assets";

/** Size decimals of an asset, from the registry (the server enforces the same). */
export const decimalsOf = (asset: string): number => (isAsset(asset) ? ASSETS[asset].szDecimals : 3);

/** `fraction` of `qty`, rounded down to whole ticks (integer math avoids float drift). */
export function closeQty(qty: number, decimals: number, fraction: number): number {
  const d = 10 ** decimals;
  return Math.floor(Math.round(qty * d) * fraction) / d;
}

/** Mirrors the server's reduce-only trigger check: stops below / TPs above the mid for longs, reversed for shorts. */
export function stopOnWrongSide(positionSide: "long" | "short", trigger: number, mid: number | undefined): boolean {
  return mid !== undefined && Number.isFinite(mid) && (positionSide === "long" ? !(trigger < mid) : !(trigger > mid));
}
