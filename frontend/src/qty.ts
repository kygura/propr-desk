/** Size decimals per asset; mirrors the server's limits. */
export const DECIMALS: Record<string, number> = { "xyz:SP500": 3, "xyz:XYZ100": 4 };

/** `fraction` of `qty`, rounded down to whole ticks (integer math avoids float drift). */
export function closeQty(qty: number, decimals: number, fraction: number): number {
  const d = 10 ** decimals;
  return Math.floor(Math.round(qty * d) * fraction) / d;
}

/** Mirrors the server's reduce-only trigger check: stops below / TPs above the mid for longs, reversed for shorts. */
export function stopOnWrongSide(positionSide: "long" | "short", trigger: number, mid: number | undefined): boolean {
  return mid !== undefined && Number.isFinite(mid) && (positionSide === "long" ? !(trigger < mid) : !(trigger > mid));
}
