// Plain constants (no zod) so the web bundle can use them without pulling in the validation library.

/** Tunables the desk controls; the UI, the validation and the agent all read these numbers. */
export const CONFIG_BOUNDS = {
  tickSeconds: { min: 300, max: 7200, def: 1800 },
  movePct: { min: 0.05, max: 5, def: 0.35 },
  nearPct: { min: 0.02, max: 2, def: 0.15 },
  minGapSeconds: { min: 60, max: 3600, def: 180 },
  pollSeconds: { min: 10, max: 300, def: 30 },
} as const;
export const MAX_HEARTBEAT_BYTES = 128 * 1024;
export const MAX_TICKS = 50;
export const STALE_MS = 5 * 60_000;
/** Max characters per heartbeat text field: the schema rejects more, the agent truncates to exactly these. Worst case (3 bytes/char) stays under MAX_HEARTBEAT_BYTES. */
export const TEXT_MAX = { host: 100, version: 40, wake: 300, decision: 1000, stopReason: 200, thesis: 20_000, journalTail: 20_000 } as const;
