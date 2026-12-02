import { ASSET_IDS, idOf, labelOf } from "../../backend/src/assets.js";
import type { DeskClient, State } from "../../client/src/index.js";
import { deeperRungs } from "./ladder.js";

export type Mids = Record<string, number>;
/** Open quantity per "asset side" key, e.g. "xyz:SP500 short" -> "66.435". */
export type Positions = Record<string, string>;
export interface Snap { at: number; mids: Mids; positions: Positions }
export type LevelKind = "order" | "stop" | "thesis";
/** A price the agent cares about: a working order or trigger, a position's stop, or a level of the thesis table. */
export interface Level { asset: string; px: number; kind?: LevelKind }
export interface WakeCfg { movePct: number; nearPct: number; minGapSec: number; tickSec: number; /** 1h-ATR move multiple (movePct is the fallback without an ATR). */ moveAtr?: number; /** Wake when within this many 1h ATRs of a level, moving toward it. */ approachAtr?: number }
/** Per-asset volatility and regime for the ATR triggers. `armed` holds the levels already announced (one wake per approach); it is mutated. */
export interface WakeCtx {
  atr: Record<string, number | null | undefined>; quiet: ReadonlySet<string>; armed: Set<string>;
  /** Resting entry brackets, with the time each last woke us as "missed fill" (once per order per hour; mutated), and the assets within 30 min after a session / event T+0. */
  /** A thesis level wakes at most once per session window per asset (level -> the window it last woke in), and not at all with our own order or stop within THESIS_COVER_ATR of it. `sessionOf` names the window an asset is in now. */
  thesisSeen?: Map<string, string>; sessionOf?: (asset: string) => string;
  brackets?: { orderId: string; asset: string; side: "long" | "short"; price: number }[]; missed?: Map<string, number>; justOpened?: ReadonlySet<string>;
}
/** A thesis level with one of our own orders or stops this close (in ATRs) is covered by that order's own approach wake. */
export const THESIS_COVER_ATR = 0.3;
export const MISSED_ATR = 1, MISSED_OPEN_ATR = 0.5, MISSED_EVERY_MS = 60 * 60_000;

/** Resting entries whose price is running away from them in the direction of their own thesis side (a short above a falling price, a long below a rising one) by 1 ATR since the last review, or 0.5 ATR just after an open; once per order per hour. */
export function missedFills(ctx: WakeCtx, last: Mids, cur: Mids, now: number): string[] {
  const out: string[] = [];
  for (const b of ctx.brackets ?? []) {
    const [from, to, a] = [last[b.asset], cur[b.asset], ctx.atr[b.asset]];
    if (!from || !to || !a || (ctx.missed?.get(b.orderId) ?? -Infinity) > now - MISSED_EVERY_MS) continue;
    const away = b.side === "short" ? from - to : to - from, behind = b.side === "short" ? b.price > to : b.price < to; // the thesis side's move since the review, and the order still on its own side of the price
    if (behind && away >= (ctx.justOpened?.has(b.asset) ? MISSED_OPEN_ATR : MISSED_ATR) * a) {
      ctx.missed?.set(b.orderId, now);
      out.push(`missed fill: ${short(b.asset)} ${b.side} limit ${b.price} now ${(Math.abs(b.price - to) / a).toFixed(1)} ATR away, thesis moving without us`);
    }
  }
  return out;
}
/** In the quiet regime the move threshold is this many times higher. */
export const QUIET_MULT = 2;
/** A level re-arms once price is more than this many ATRs away. */
export const REARM_ATR = 1;

const MOVERS = ASSET_IDS;
const short = labelOf;
const pct = (a: number, b: number) => ((a - b) / b) * 100;

/** Levels that price is closing in on (within `approachAtr` x ATR, nearer than at the last snapshot) and has not announced yet; announces them in `armed` and re-arms those more than REARM_ATR away. */
export function approaching(levels: Level[], last: Mids, cur: Mids, ctx: WakeCtx, approachAtr: number): string[] {
  const out: string[] = [];
  for (const { asset, px, kind = "order" } of levels) {
    const [from, to, a] = [last[asset], cur[asset], ctx.atr[asset]];
    if (!to || !a || ctx.quiet.has(asset)) continue; // a quiet market is never announced (nor armed): nobody would act on it
    const key = `${asset}|${kind}|${px}`, d = Math.abs(to - px);
    if (d > REARM_ATR * a) ctx.armed.delete(key);
    else if (!ctx.armed.has(key) && d <= approachAtr * a && from && d < Math.abs(from - px)) {
      if (kind === "thesis") {
        if (levels.some((l) => l.asset === asset && l.kind !== "thesis" && Math.abs(l.px - px) <= THESIS_COVER_ATR * a)) continue; // our own order or stop sits there: its approach covers it
        const win = ctx.sessionOf?.(asset);
        if (win !== undefined) { if (ctx.thesisSeen?.get(key) === win) continue; ctx.thesisSeen?.set(key, win); }
      }
      ctx.armed.add(key);
      out.push(`${short(asset)} ${to} approaching ${kind} level ${px} (${(d / a).toFixed(1)} ATR)`);
    }
  }
  return out;
}

/** Forget the approaches in this wake (it was not delivered to a model: budget or hourly cap), so the next poll announces them again. */
export function unarm(wake: string, armed: Set<string>, thesisSeen?: Map<string, string>): void {
  for (const w of classifyWake(wake)) {
    const px = w.kind === "approach" ? w.text.match(/ level (\S+) \(/)?.[1] : undefined;
    if (px) { armed.delete(`${idOf(w.label!)}|${w.level}|${Number(px)}`); thesisSeen?.delete(`${idOf(w.label!)}|${w.level}|${Number(px)}`); }
  }
}

/** Pure but for `ctx.armed`: why should we run a tick now? null = keep sleeping. `levels` are working-order prices / triggers, position stops and thesis levels; without `ctx` only the percent rules apply. */
export function wakeReason(cfg: WakeCfg, last: Snap, cur: Snap, levels: Level[], ctx?: WakeCtx): string | null {
  const mins = Math.round((cur.at - last.at) / 60_000);
  if (cur.at - last.at < cfg.minGapSec * 1000) return null;
  for (const k of new Set([...Object.keys(last.positions), ...Object.keys(cur.positions)])) {
    const was = last.positions[k], now = cur.positions[k];
    if (was !== now) {
      const rest = !now && ctx?.brackets?.some((b) => `${b.asset} ${b.side}` === k); // a ladder's other rungs (or any entry) of that side keep resting after the exit and could re-enter a spent thesis
      return `position ${!was ? "opened" : !now ? "closed" : "changed"}: ${k} ${was ?? "-"} -> ${now ?? "-"}${rest ? " (entries of that side still REST, maybe a ladder's other rungs: cancel_order ladder=true, or keep them if the thesis stands)" : ""}`;
    }
  }
  for (const a of MOVERS) {
    const [from, to] = [last.mids[a], cur.mids[a]];
    if (!from || !to) continue;
    const m = pct(to, from), mult = ctx?.quiet.has(a) ? QUIET_MULT : 1, atr = ctx?.atr[a];
    const moved = `${short(a)} ${m > 0 ? "+" : ""}${m.toFixed(2)}%`;
    if (cfg.moveAtr && atr) {
      const n = Math.abs(to - from) / atr;
      if (n >= cfg.moveAtr * mult) return `${moved} (${n.toFixed(1)} ATR) in ${mins}m`;
    } else if (Math.abs(m) >= cfg.movePct * mult) return `${moved} in ${mins}m`;
  }
  for (const { asset, px, kind } of levels) {
    if (kind === "thesis") continue; // thesis levels only wake on an approach
    const [from, to] = [last.mids[asset], cur.mids[asset]];
    if (!to) continue;
    // Only on entering the zone: price already hovering there at the last tick must not re-wake every min gap.
    if (Math.abs(pct(to, px)) <= cfg.nearPct && !(from && Math.abs(pct(from, px)) <= cfg.nearPct)) return `${short(asset)} ${to} within ${cfg.nearPct}% of order level ${px}`;
  }
  if (ctx) {
    const missed = missedFills(ctx, last.mids, cur.mids, cur.at);
    if (missed.length) return missed.join(" | ");
  }
  if (ctx && cfg.approachAtr) {
    const hits = approaching(levels, last.mids, cur.mids, ctx, cfg.approachAtr);
    if (hits.length) return hits.join(" | ");
  }
  return cur.at - last.at >= cfg.tickSec * 1000 ? "scheduled" : null;
}

export type WakeKind = "scheduled" | "startup" | "manual" | "position-open-close" | "position-change" | "event" | "session" | "race" | "vol" | "move" | "level" | "approach" | "upkeep" | "missed" | "chase" | "other";
export interface WakeInfo { kind: WakeKind; /** the move in percent, for kind "move" */ pct?: number; /** the market named, for kind "move", "approach" and "vol" */ label?: string; /** the direction of the move, for kind "vol" */ dir?: "up" | "down"; /** the kind of level, for kind "approach" */ level?: LevelKind; text: string }

/** The one place that reads a wake reason back (it is the inverse of wakeReason and the event / session wakes): a wake may join several moments with " | ". */
export function classifyWake(wake: string): WakeInfo[] {
  return wake.split(" | ").map((text) => {
    const move = text.match(/^(\S+) ([+-]?\d+(?:\.\d+)?)%(?: \(\d+(?:\.\d+)? ATR\))? in \d+m$/);
    if (move) return { kind: "move", pct: Number(move[2]), label: move[1], text };
    const near = text.match(/^(\S+) \S+ approaching (order|stop|thesis) level /);
    if (near) return { kind: "approach", label: near[1], level: near[2] as LevelKind, text };
    if (/^position (opened|closed)/.test(text)) return { kind: "position-open-close", text };
    if (/^position /.test(text)) return { kind: "position-change", text };
    if (/^event T[-+]\d+:/.test(text)) return { kind: "event", text };
    if (/^session T[-+]\d+:/.test(text)) return { kind: "session", text };
    if (/^race review: /.test(text)) return { kind: "race", text };
    const vol = text.match(/^vol (\S+) (up|down): /);
    if (vol) return { kind: "vol", label: vol[1], dir: vol[2] as "up" | "down", text };
    if (/^chase ended /.test(text)) return { kind: "chase", text };
    if (/^missed fill: /.test(text)) return { kind: "missed", text };
    if (/^upkeep: /.test(text)) return { kind: "upkeep", text };
    if (/ of order level /.test(text)) return { kind: "level", text };
    if (text === "manual" || text === "scheduled" || text === "startup") return { kind: text, text };
    return { kind: "other", text };
  });
}

export async function fetchMids(): Promise<Mids> {
  const res = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "allMids", dex: "xyz" }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid allMids ${res.status}`);
  return Object.fromEntries(Object.entries((await res.json()) as Record<string, string>).map(([k, v]) => [k, Number(v)]));
}

/** Positions and working-order levels from the desk state (the only non-free call, so callers throttle it). */
export async function fetchDesk(desk: DeskClient): Promise<{ positions: Positions; levels: Level[]; full: State["positions"]; orders: State["orders"] }> {
  const s = await desk.state();
  return {
    positions: Object.fromEntries(s.positions.map((p) => [`${p.asset} ${p.positionSide}`, p.quantity])),
    full: s.positions,
    orders: s.orders,
    levels: levelsOf(s.orders),
  };
}

/** The prices of working orders and triggers; stops are marked, so an approach to one is told apart. A ladder's rungs are one level (its nearest), so an approach wakes once. */
export const levelsOf = (orders: State["orders"]): Level[] => {
  const deeper = deeperRungs(orders);
  return orders.filter((o) => !deeper.has(o.orderId)).flatMap((o) => [o.price, o.triggerPrice].filter(Boolean).map((px) => ({ asset: o.asset, px: Number(px), kind: (/stop/.test(o.type) ? "stop" : "order") as LevelKind })));
};
