import { ASSETS, type AssetId } from "./assets.js";
// Plain constants (no zod) so the web bundle can use them without pulling in the validation library.

/** Tunables the desk controls; the UI, the validation and the agent all read these numbers. */
export const CONFIG_BOUNDS = {
  tickSeconds: { min: 60, max: 86400, def: 1800 },
  movePct: { min: 0.05, max: 5, def: 0.7 },
  nearPct: { min: 0.02, max: 2, def: 0.15 },
  moveAtr: { min: 0.1, max: 5, def: 1 }, // wake when price moved this many 1h ATRs since the last snapshot (movePct is the fallback without an ATR); doubled in the quiet regime
  approachAtr: { min: 0.1, max: 3, def: 0.5 }, // wake when price closes to within this many 1h ATRs of a key level
  activeTickSeconds: { min: 60, max: 86400, def: 600 }, // scheduled backstop tick while any market is in an active regime (session window or event)
  maxIdleMin: { min: 10, max: 720, def: 30 }, // a scheduled tick with nothing materially changed skips the LLM, but one runs at least this often
  chaseMaxSlipPct: { min: 0.01, max: 0.5, def: 0.05 }, // a chase limit may sit this far through the mid (marketable)
  chaseMaxPct: { min: 0.1, max: 2, def: 0.4 }, // a chase is abandoned when price has run this far from its first price, in the thesis direction
  chaseMaxMin: { min: 1, max: 120, def: 20 }, // or when it has lasted this many minutes
  quietTickSeconds: { min: 60, max: 86400, def: 1800 }, // and while every market is quiet
  minGapSeconds: { min: 30, max: 3600, def: 180 },
  pollSeconds: { min: 10, max: 300, def: 30 },
  newsEveryMinutes: { min: 10, max: 720, def: 180 }, // the news digest is refreshed at least this often (sooner on a big move)
  staleSetupHours: { min: 1, max: 72, def: 6 }, // an unfilled entry older than this is re-evaluated
  maxEntryDistancePct: { min: 0.1, max: 5, def: 0.6 }, // so is one farther than this from the price
  dailyBudgetUsd: { min: 1, max: 100, def: 40 }, // hard cap on the agent's own LLM spend per UTC day
  maxQuietHours: { min: 1, max: 48, def: 2 }, // the decider runs at least this often, whatever the screener says
  softPersist: { min: 1, max: 10, def: 1 }, // a soft trigger must persist this many consecutive wakes (or be joined by another) to wake the manager
  softCooldownMin: { min: 10, max: 1440, def: 30 }, // and then stays quiet this long per key
  maxEscalationsPerHour: { min: 1, max: 20, def: 20 }, // everything except a position opening or closing
  minEntryOffsetPct: { min: 0.05, max: 2, def: 0.1 }, // an opening limit rests at least this far from the mid
  levelTolerancePct: { min: 0.05, max: 1, def: 0.15 }, // and sits this close to the level it is anchored to
  minStopAtr: { min: 0.1, max: 3, def: 0.5 }, // the stop is at least this many 4h ATRs from the entry
  minRR: { min: 1, max: 5, def: 1.5 }, // reward to risk of a bracket
  maxNewEntriesPerDay: { min: 1, max: 20, def: 12 }, // entry orders placed per UTC day
  reentryCooldownMin: { min: 10, max: 1440, def: 30 }, // quiet time on an asset after a stop-out
  minConfidence: { min: 1, max: 5, def: 2 }, // confidence score (0-5) an entry needs
  catalystHorizonH: { min: 1, max: 72, def: 12 }, // an event or session window within this many hours gives the catalyst point
  volExpansionAtr: { min: 1, max: 5, def: 1.8 }, // a closed 1h candle whose true range is this many times its ATR14 wakes the decider (vol watcher)
  volCooldownMin: { min: 15, max: 480, def: 60 }, // at most one volatility wake per asset per this many minutes
  targetLeverage: { min: 1, max: 40, def: 40 }, // the leverage the agent aims for; the competition cap is 40x
} as const;
/** The highest leverage of any market (each asset has its own, lower or equal, cap in assets.ts). Propr's public /leverage-limits/effective says 10x but the competition account runs 40x, so this is ours; Propr stays the authority. */
export const MAX_LEVERAGE = 40;
/** Isolated margin: the share of the initial-margin distance (entry/leverage) assumed lost to maintenance margin. Conservative for Hyperliquid, whose maintenance margin is 1/(2 x asset max leverage). */
export const LIQ_BUFFER = 0.5;
/** A stop must sit within this share of the entry-to-liquidation distance, leaving room for slippage and a fill away from the mid. */
export const STOP_LIQ_SHARE = 0.8;
/** Propr's advisory max leverage for an asset out of GET /leverage-limits/effective: its override, else the index default. Null when the shape is not what we expect. */
export function parseProprLimit(json: unknown, asset: string): number | null {
  const j = json as { defaults?: Record<string, unknown>; overrides?: Record<string, unknown> } | null;
  const v = j?.overrides?.[asset] ?? j?.defaults?.index;
  return typeof v === "number" && v > 0 ? v : null;
}
/** Whole numbers from 1 to the asset's tournament cap (MAX_LEVERAGE when no asset is given). */
export function leverageError(leverage: number, asset?: AssetId): string | null {
  const max = asset ? ASSETS[asset].maxLeverage : MAX_LEVERAGE;
  return Number.isInteger(leverage) && leverage >= 1 && leverage <= max ? null : `leverage must be a whole number from 1 to ${max}${asset ? ` for ${ASSETS[asset].label}` : ""}`;
}
/** Estimated liquidation price of an isolated position: entry -/+ entry/leverage x (1 - LIQ_BUFFER). */
export function liquidationPrice(side: "long" | "short", entry: number, leverage: number): number {
  const d = (entry / leverage) * (1 - LIQ_BUFFER);
  return side === "long" ? entry - d : entry + d;
}
/** Share (percent) of the margin-allowed size an entry may use at confidence 3, 4 and 5. */
export const CONFIDENCE_SIZE_DEFAULT = { 3: 100, 4: 100, 5: 100 } as const;
/** The risk ladder: five rungs, each the band of risk (entry to stop, in % of equity) an agent entry is sized into. Code picks the rung (agent/src/rung.ts); a smaller order is raised to the band's min, a bigger one cut to its max. */
export const RISK_LADDER_DEFAULT = [{ min: 5, max: 8 }, { min: 10, max: 12 }, { min: 15, max: 18 }, { min: 20, max: 25 }, { min: 25, max: 35 }] as const;
/** Models the decider may run on (alias ids), and its effort. */
export const DECIDER_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5"] as const;
export const DECIDER_EFFORTS = ["low", "medium", "high"] as const;
/** How hard the agent hunts for trades (the prompt's bar only; it does not touch scheduling). */
export const AGGRESSIVENESS = ["low", "normal", "high"] as const;
export const MAX_HEARTBEAT_BYTES = 128 * 1024;
export const MAX_TICKS = 50;
export const STALE_MS = 5 * 60_000;
/** Max characters per heartbeat text field: the schema rejects more, the agent truncates to exactly these. Worst case (3 bytes/char) stays under MAX_HEARTBEAT_BYTES. */
export const TEXT_MAX = { host: 100, version: 40, wake: 300, decision: 1000, stopReason: 200, thesis: 20_000, journalTail: 20_000 } as const;
