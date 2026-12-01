// Plain constants (no zod) so the web bundle can use them without pulling in the validation library.

/** [min, max, default] per tunable; the UI and the agent read the same numbers. */
export const CONFIG_BOUNDS = {
  tickSeconds: [300, 7200, 1800],
  movePct: [0.05, 5, 0.35],
  nearPct: [0.02, 2, 0.15],
  minGapSeconds: [60, 3600, 180],
  pollSeconds: [10, 300, 30],
} as const;
export const MAX_HEARTBEAT_BYTES = 64 * 1024;
export const MAX_TICKS = 50;
export const STALE_MS = 5 * 60_000;
