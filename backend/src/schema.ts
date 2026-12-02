import { z } from "zod";
import { AGGRESSIVENESS, CONFIDENCE_SIZE_DEFAULT, CONFIG_BOUNDS, RISK_LADDER_DEFAULT, DECIDER_EFFORTS, DECIDER_MODELS, leverageError, liquidationPrice, MAX_LEVERAGE, STOP_LIQ_SHARE, TEXT_MAX } from "./limits.js";
import { ASSET_IDS, ASSETS, type AssetId } from "./assets.js";

export const asset = z.enum(ASSET_IDS);
const side = z.enum(["long", "short"]);
const px = z.number().positive();
const note = z.string().max(500).optional();
// Ids go straight into URL paths, so only allow URN-ish characters (and no leading dot).
const id = z.string().regex(/^[A-Za-z0-9:_-][A-Za-z0-9:_.-]{0,100}$/);
// Client-chosen ULID that makes a retried request idempotent upstream.
const clientId = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/).optional();
const position = { positionId: id, asset, positionSide: side, quantity: px, note, clientId };

export const bracketSchema = z.object({
  asset, side, quantity: px, entryPrice: px.optional(), stop: px, takeProfit: px, note, clientId,
  /** Set by the agent's liquidation upkeep when it re-places a bracket it had to cancel: only the structural guards apply (isolated, leverage maximum, liquidation buffer, caps, margin), not the strict entry rules (reward:risk, ATR stop floor, anti-chase) that a fresh entry must pass. */
  upkeep: z.boolean().optional(),
});
export const reduceSchema = z
  .object({ ...position, type: z.enum(["market", "stop_market", "take_profit_market"]), triggerPrice: px.optional() })
  .refine((r) => r.type === "market" || r.triggerPrice !== undefined, {
    message: "triggerPrice is required for stop_market / take_profit_market",
    path: ["triggerPrice"],
  });
export const moveStopSchema = z.object({ ...position, triggerPrice: px });
export const closeSchema = z.object(position);
export const cancelSchema = z.object({ orderId: id, note });
export const leverageSchema = z.object({ asset, leverage: z.number().int().min(1).max(MAX_LEVERAGE), note })
  .superRefine((v, ctx) => {
    const bad = leverageError(v.leverage, v.asset);
    if (bad) ctx.addIssue({ code: "custom", message: bad, path: ["leverage"] });
  });

/** The stop must trigger well before the estimated liquidation price (within STOP_LIQ_SHARE of the distance), or the exchange liquidates first. `entry` is the mid for a market entry. */
export function liquidationStopError(side: "long" | "short", entry: number, stop: number, leverage: number): string | null {
  const liq = liquidationPrice(side, entry, leverage);
  const limit = entry + (liq - entry) * STOP_LIQ_SHARE;
  return (side === "long" ? stop > limit : stop < limit)
    ? null
    : `stop ${stop} is too close to the estimated liquidation price ${liq.toFixed(2)} at ${leverage}x (stop must be ${side === "long" ? "above" : "below"} ${limit.toFixed(2)}); use a tighter stop or less leverage`;
}

type OrderLike = { orderId: string; asset: string; type: string; side: string; positionSide?: string; price?: string; triggerPrice?: string; reduceOnly?: boolean; orderGroupId?: string | null; status?: string };
type PositionLike = { asset: string; positionSide: "long" | "short"; entryPrice: string };
export interface CoveredStop { what: string; side: "long" | "short"; entry: number; stop: number }

const isEntry = (o: OrderLike) => o.reduceOnly !== true && o.type === "limit" && Number(o.price) > 0 && (o.positionSide === "long" || o.positionSide === "short");

/**
 * The ids of the reduce-only legs that belong to a resting limit entry (a partly filled one included: its legs are sized for the whole entry and still cover its remainder), not to
 * an open position. ONE definition of "not the position's stop": the position's stop, the no-stop check, breakeven, move-stop and close all leave these out.
 */
export function waitingLegIds(orders: OrderLike[]): Set<string> {
  const legs = new Set<string>();
  for (const e of orders.filter(isEntry)) for (const x of orders) if (x.asset === e.asset && x.reduceOnly === true && (e.orderGroupId ? x.orderGroupId === e.orderGroupId : !x.orderGroupId && x.side !== e.side)) legs.add(x.orderId);
  return legs;
}

/**
 * The stops the liquidation buffer must hold on an asset: each open position (against its entry price, with its tightest working reduce-only stop) and each resting
 * limit entry (against its limit price, with the stop leg of its order group). Positions and entries without a stop have nothing to check.
 */
export function coveredStops(asset: string, positions: PositionLike[], orders: OrderLike[]): CoveredStop[] {
  const mine = orders.filter((o) => o.asset === asset), out: CoveredStop[] = [], legs = waitingLegIds(mine);
  const isStop = (o: OrderLike) => o.reduceOnly === true && /stop/.test(o.type) && Number(o.triggerPrice) > 0;
  for (const e of mine.filter(isEntry)) {
    const group = mine.filter((x) => x.reduceOnly === true && (e.orderGroupId ? x.orderGroupId === e.orderGroupId : !x.orderGroupId && x.side !== e.side));
    const stop = group.find(isStop);
    if (stop) out.push({ what: `the resting ${e.positionSide} entry at ${e.price}`, side: e.positionSide as "long" | "short", entry: Number(e.price), stop: Number(stop.triggerPrice) });
  }
  for (const p of positions.filter((x) => x.asset === asset)) {
    const stops = mine.filter((o) => isStop(o) && !legs.has(o.orderId) && o.side === (p.positionSide === "long" ? "sell" : "buy")).map((o) => Number(o.triggerPrice));
    if (stops.length) out.push({ what: `the open ${p.positionSide} position (entry ${p.entryPrice})`, side: p.positionSide, entry: Number(p.entryPrice), stop: p.positionSide === "long" ? Math.max(...stops) : Math.min(...stops) });
  }
  return out;
}

/** The highest whole leverage up to `cap` at which every covered stop on the asset is inside the liquidation buffer (null: none). */
export function maxChangeLeverage(asset: string, positions: PositionLike[], orders: OrderLike[], cap: number): number | null {
  const cov = coveredStops(asset, positions, orders);
  for (let l = Math.floor(cap); l >= 1; l--) if (cov.every((c) => liquidationStopError(c.side, c.entry, c.stop, l) === null)) return l;
  return null;
}

/**
 * The one guard on changing an asset's leverage, up or down, at any time (also with a position or working orders): every stop on the asset must stay inside the
 * liquidation buffer at the new leverage. Names the stop that fails and the highest leverage that works.
 */
export function leverageChangeError(asset: AssetId, leverage: number, positions: PositionLike[], orders: OrderLike[]): string | null {
  const bad = coveredStops(asset, positions, orders).find((c) => liquidationStopError(c.side, c.entry, c.stop, leverage) !== null);
  if (!bad) return null;
  const ok = maxChangeLeverage(asset, positions, orders, ASSETS[asset].maxLeverage);
  return `${ASSETS[asset].label} ${leverage}x would put the stop ${bad.stop} of ${bad.what} outside the liquidation buffer (${liquidationStopError(bad.side, bad.entry, bad.stop, leverage)}); ${ok === null ? "no leverage keeps every stop inside it: move the stop first" : `the highest leverage that keeps every stop inside it is ${ok}x`}`;
}

/**
 * Leverage rules for a new bracket, shared by the server and the agent so no client can skip them: isolated margin only (the liquidation
 * estimate holds only there), leverage within the market's tournament maximum, and the stop inside the liquidation buffer.
 */
export function leverageGuardError(a: { asset: AssetId; side: "long" | "short"; ref: number; stop: number; leverage: number; marginMode: string }): string | null {
  const { label, maxLeverage } = ASSETS[a.asset];
  if (a.marginMode !== "isolated") return `${label} margin mode is ${a.marginMode}: only isolated margin is allowed`;
  if (a.leverage > maxLeverage) return `${label} leverage is ${a.leverage}x, above its ${maxLeverage}x maximum: lower it first`;
  return liquidationStopError(a.side, a.ref, a.stop, a.leverage);
}

/** Notional (USD) already committed on `asset`: open positions at the mid (entry price without one) plus working entry orders. Reduce-only legs add nothing. */
export function exposureUsd(
  asset: AssetId,
  positions: { asset: string; quantity: string; entryPrice: string }[],
  orders: { asset: string; type: string; quantity: string; price?: string; reduceOnly?: boolean }[],
  mids: Record<string, number | undefined>,
): number {
  const mid = mids[asset];
  const held = positions.filter((p) => p.asset === asset).reduce((s, p) => s + (Number(p.quantity) || 0) * (mid && mid > 0 ? mid : Number(p.entryPrice) || 0), 0);
  const resting = orders.filter((o) => o.asset === asset && o.reduceOnly !== true && (o.type === "limit" || o.type === "market"))
    .reduce((s, o) => s + (Number(o.quantity) || 0) * (Number(o.price) || mid || 0), 0);
  return held + resting;
}

/** The market's tournament cap covers the new order together with what is already there. */
export function capError(asset: AssetId, existing: number, add: number): string | null {
  const { label, capNotional } = ASSETS[asset];
  return existing + add <= capNotional
    ? null
    : `${label} notional would be ${Math.round(existing + add)} (${Math.round(existing)} already open or resting + ${Math.round(add)} new), over the tournament cap ${capNotional}`;
}

/** Stop and take-profit must sit on opposite sides of the reference price, the right way round. */
export function bracketError(s: "long" | "short", ref: number, stop: number, tp: number): string | null {
  const ok = s === "long" ? stop < ref && ref < tp : tp < ref && ref < stop;
  return ok
    ? null
    : s === "long"
      ? `Long needs stop < ${ref} < take profit (got stop ${stop}, TP ${tp})`
      : `Short needs take profit < ${ref} < stop (got stop ${stop}, TP ${tp})`;
}

/** A reduce-only stop / take-profit must not trigger immediately: it has to sit on the protective side of the mid. */
export function triggerError(positionSide: "long" | "short", type: string, trigger: number, mid: number): string | null {
  const below = (positionSide === "long") === (type === "stop_market");
  return (below ? trigger < mid : trigger > mid)
    ? null
    : `${positionSide} ${type} trigger must be ${below ? "below" : "above"} the mid ${mid} (got ${trigger})`;
}

/** Quantity must be a whole number of the asset's size ticks; reject rather than round. */
export function qtyError(a: z.infer<typeof asset>, qty: number): string | null {
  const dec = ASSETS[a].szDecimals, d = 10 ** dec;
  if (qty * d < 1 - 1e-6) return `quantity: ${a} needs at least one size tick (${(1 / d).toFixed(dec)})`;
  return Math.abs(qty * d - Math.round(qty * d)) < 1e-6 ? null : `quantity: ${a} allows at most ${dec} decimals`;
}

export { AGGRESSIVENESS, CONFIG_BOUNDS, DECIDER_EFFORTS, DECIDER_MODELS, leverageError, MAX_HEARTBEAT_BYTES, MAX_TICKS, STALE_MS, TEXT_MAX } from "./limits.js";

// --- Agent control center -------------------------------------------------------------------------------------------

const bounded = (k: keyof typeof CONFIG_BOUNDS) => z.number().min(CONFIG_BOUNDS[k].min).max(CONFIG_BOUNDS[k].max);

export const configSchema = z.object({
  paused: z.boolean(),
  dryRun: z.boolean(),
  tickSeconds: bounded("tickSeconds").int(),
  movePct: bounded("movePct"),
  nearPct: bounded("nearPct"),
  moveAtr: bounded("moveAtr"),
  approachAtr: bounded("approachAtr"),
  activeTickSeconds: bounded("activeTickSeconds").int(),
  quietTickSeconds: bounded("quietTickSeconds").int(),
  maxIdleMin: bounded("maxIdleMin").int(),
  chaseMaxSlipPct: bounded("chaseMaxSlipPct"),
  chaseMaxPct: bounded("chaseMaxPct"),
  chaseMaxMin: bounded("chaseMaxMin").int(),
  /** false = no NEW entries while the asset is in the quiet regime (no session window or scheduled event near). Management of open positions is never blocked. */
  quietEntries: z.boolean(),
  volExpansionAtr: bounded("volExpansionAtr"),
  volCooldownMin: bounded("volCooldownMin").int(),
  /** true = a second model reviews the decider's refusals on a volatility wake, and can send it back once. */
  volReview: z.boolean(),
  minGapSeconds: bounded("minGapSeconds").int(),
  pollSeconds: bounded("pollSeconds").int(),
  targetLeverage: bounded("targetLeverage").int(),
  newsEveryMinutes: bounded("newsEveryMinutes").int(),
  staleSetupHours: bounded("staleSetupHours"),
  maxEntryDistancePct: bounded("maxEntryDistancePct"),
  aggressiveness: z.enum(AGGRESSIVENESS),
  dailyBudgetUsd: bounded("dailyBudgetUsd"),
  maxQuietHours: bounded("maxQuietHours"),
  deciderModel: z.enum(DECIDER_MODELS),
  deciderEffort: z.enum(DECIDER_EFFORTS),
  managerModel: z.enum(DECIDER_MODELS),
  softPersist: bounded("softPersist").int(),
  softCooldownMin: bounded("softCooldownMin").int(),
  maxEscalationsPerHour: bounded("maxEscalationsPerHour").int(),
  minEntryOffsetPct: bounded("minEntryOffsetPct"),
  levelTolerancePct: bounded("levelTolerancePct"),
  minStopAtr: bounded("minStopAtr"),
  minRR: bounded("minRR"),
  maxNewEntriesPerDay: bounded("maxNewEntriesPerDay").int(),
  reentryCooldownMin: bounded("reentryCooldownMin").int(),
  /** What POST /bracket (web and TUI orders) enforces: "strict" = limit-only, reward:risk, 4h-ATR stop floor, anti-chase; "structural" = only isolated, liquidation, margin, leverage and caps. NEITHER applies the confidence score or its size cut: a manual order carries no evidence to score, so that gate (and the level, event, daily-entry and re-entry rules) is the agent's alone. The agent is always strict. */
  manualEntryRules: z.enum(["strict", "structural"]),
  minConfidence: bounded("minConfidence").int(),
  catalystHorizonH: bounded("catalystHorizonH"),
  /** Share (%) of the margin-allowed size at confidence 3, 4 and 5: a higher score never gets less. */
  confidenceSize: z.object({ 3: z.number().min(1).max(100), 4: z.number().min(1).max(100), 5: z.number().min(1).max(100) }).refine((s) => s[3] <= s[4] && s[4] <= s[5], { message: "confidenceSize must not decrease with the score (3 <= 4 <= 5)" }),
  /** The risk ladder: 5 rungs of { min, max } risk (% of equity, entry to stop). The agent's entry is sized into the band of the rung that code picks; bands never decrease from rung to rung. */
  riskLadder: z.array(z.object({ min: z.number().min(0).max(50), max: z.number().min(0).max(50) }).refine((r) => r.min <= r.max, { message: "a rung's min must not exceed its max" })).length(5).refine((l) => l.every((r, i) => i === 0 || (r.min >= l[i - 1]!.min && r.max >= l[i - 1]!.max)), { message: "riskLadder must not decrease from rung to rung" }),
});
/** PUT body: any subset of the settings. tickNowAt is only set by POST /agent/tick-now. */
export const configPatchSchema = configSchema.partial().strict().refine((p) => Object.keys(p).length > 0, { message: "no settings given" });
/** The whole config as stored and as the agent receives it. */
export const agentConfigSchema = configSchema.extend({ tickNowAt: z.string().nullable() });
export type AgentConfig = z.infer<typeof agentConfigSchema>;
export const DEFAULT_CONFIG: AgentConfig = {
  paused: false, dryRun: false, tickNowAt: null, quietEntries: true, volReview: true, aggressiveness: "high", manualEntryRules: "strict", confidenceSize: { ...CONFIDENCE_SIZE_DEFAULT }, riskLadder: RISK_LADDER_DEFAULT.map((r) => ({ ...r })), deciderModel: "claude-opus-5-5", deciderEffort: "medium", managerModel: "claude-sonnet-5-5",
  ...(Object.fromEntries(Object.entries(CONFIG_BOUNDS).map(([k, b]) => [k, b.def])) as Record<keyof typeof CONFIG_BOUNDS, number>),
};

// Heartbeat text can derive from web search results and ends up in terminals: drop control characters (keeps \n and \t).
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const text = (max: number) => z.string().max(max).transform((s) => s.replace(CONTROL_CHARS, ""));
const count = z.number().int().nonnegative();
/** The agent's LLM spend for the current UTC day. `mode`: ok, restricted (>= 80%: only position/fill/stop events escalate), exhausted (>= 100%: no LLM calls until midnight UTC). */
export const budgetSchema = z.object({
  day: z.string().max(10), spentUsd: z.number().nonnegative(), capUsd: z.number().nonnegative(),
  mode: z.enum(["ok", "restricted", "exhausted"]), screens: count, escalations: count,
});
export type BudgetInfo = z.infer<typeof budgetSchema>;
/** Scheduled catalysts the agent knows about (next few), for display. */
export const eventsSchema = z.array(z.object({ at: z.string().max(30), name: z.string().max(100), markets: z.string().max(100) })).max(8);
/** An entry the agent placed, with its confidence score and which factors earned a point. */
export const entrySchema = z.object({ orderId: z.string().max(100), asset: z.string().max(30), side: z.enum(["long", "short"]), score: z.number().int().min(0).max(5), factors: z.string().max(200), qty: z.number(), leverage: z.number().int().optional(), at: z.string().max(30) });
export type EntryRecord = z.infer<typeof entrySchema>;
export const heartbeatSchema = z.object({
  entries: z.array(entrySchema).max(8).optional(), // placed during this tick (kept in the tick)
  recentEntries: z.array(entrySchema).max(8).optional(), // the last few overall (live status)
  degraded: z.string().max(200).optional(), // e.g. "state file corrupt: spend.json"
  budget: budgetSchema.optional(),
  events: eventsSchema.optional(),
  sessions: eventsSchema.optional(),
  regime: z.string().max(100).optional(), // "indices active, gold quiet, oil quiet"
  at: z.iso.datetime(), // for a tick: when it finished, so a resent report is recognisable
  host: text(TEXT_MAX.host).pipe(z.string().min(1)),
  version: text(TEXT_MAX.version),
  wake: text(TEXT_MAX.wake).optional(), // present = this heartbeat carries a finished tick
  decision: text(TEXT_MAX.decision).optional(),
  stopReason: text(TEXT_MAX.stopReason).nullish(),
  tokens: z.object({ in: count, out: count, cacheRead: count, cacheWrite: count.optional() }).optional(),
  searches: count.optional(),
  thesisUpdates: count.optional(),
  thesis: text(TEXT_MAX.thesis).optional(),
  journalTail: text(TEXT_MAX.journalTail).optional(),
  costUsd: z.number().nonnegative().max(1000).optional(),
});
export type Heartbeat = z.infer<typeof heartbeatSchema>;

export const tickSchema = heartbeatSchema.omit({ version: true, thesis: true, journalTail: true, wake: true, budget: true, events: true, sessions: true, regime: true, degraded: true, recentEntries: true }).extend({ wake: z.string() });
export type AgentTick = z.infer<typeof tickSchema>;
/** Liveness, written by every heartbeat (agent/live.json). `receivedAt` is the desk's clock; the agent's is never trusted. */
export const liveSchema = z.object({
  receivedAt: z.string(), at: z.string(), host: z.string(), version: z.string(),
  conflict: z.object({ hosts: z.array(z.string()), since: z.string() }).optional(), // two hosts are beating at once
  budget: budgetSchema.optional(),
  events: eventsSchema.optional(),
  sessions: eventsSchema.optional(),
  regime: z.string().max(100).optional(),
  degraded: z.string().max(200).optional(),
  recentEntries: z.array(entrySchema).max(8).optional(),
});
/** The last finished tick, written only by tick heartbeats (agent/status.json). */
export const tickStatusSchema = z.object({ lastTick: tickSchema.optional(), thesis: z.string().optional(), journalTail: z.string().optional() });
export type AgentStatus = z.infer<typeof liveSchema> & z.infer<typeof tickStatusSchema>;
/** `errors` lists the stored docs that could not be read, so the rest still shows. */
export interface AgentView { config: AgentConfig; status: AgentStatus | null; ticks: AgentTick[]; stale: boolean; errors?: string[] }
