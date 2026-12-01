import type { State } from "../../client/src/index.js";
import { readState, writeAtomic } from "./atomic.js";

const MIN = 60_000;
export const MATERIAL_ATR = 0.5; // a move of this many 1h ATRs on an asset we hold or rest an order on is material
export const RESTART_MIN = 20; // a restart this soon after an LLM evaluation, with the same orders and positions, costs nothing

/** What the last LLM evaluation looked at: compared with now, it says whether anything material changed. */
export interface Fingerprint {
  at: number; orders: string; positions: string; held: string[]; mids: Record<string, number>;
  newsAt: number | null; thesis: string; windows: string;
}

const djb2 = (s: string) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return String(h >>> 0); };

export function fingerprint(i: { now: number; state: Pick<State, "orders" | "positions" | "mids">; newsAt: number | null; thesisText: string; windows: string }): Fingerprint {
  const orders = i.state.orders.map((o) => `${o.orderId}:${o.status}:${o.price ?? o.triggerPrice ?? ""}`).sort().join("|");
  const positions = i.state.positions.map((p) => `${p.asset} ${p.positionSide} ${p.quantity}`).sort().join("|");
  const held = [...new Set([...i.state.orders.map((o) => o.asset), ...i.state.positions.map((p) => p.asset)])].sort();
  return { at: i.now, orders, positions, held, mids: { ...i.state.mids }, newsAt: i.newsAt, thesis: djb2(i.thesisText), windows: i.windows };
}

const hhmm = (t: number) => new Date(t).toISOString().slice(11, 16) + "Z";

/**
 * Why the LLM can be skipped for this wake, or null (run it). A plain "scheduled" wake is skipped when, since the last evaluation, nothing material changed: no order or
 * position change, no new news digest, no thesis edit, no session / event window boundary, and no move of MATERIAL_ATR x the 1h ATR (movePct without an ATR) on an asset with
 * a position or order; one always runs after `maxIdleMin`. A "startup" wake is skipped when the last evaluation was under RESTART_MIN ago and the orders and positions are the same.
 */
export function skipReason(prev: Fingerprint | null, cur: Fingerprint, o: { wake: string; maxIdleMin: number; atr: Record<string, number | null | undefined>; movePct: number }): string | null {
  if (!prev) return null;
  if (o.wake === "startup") return cur.at - prev.at < RESTART_MIN * MIN && prev.orders === cur.orders && prev.positions === cur.positions ? `restart: state unchanged since ${hhmm(prev.at)}` : null;
  if (o.wake !== "scheduled" || cur.at - prev.at >= o.maxIdleMin * MIN) return null;
  if (prev.orders !== cur.orders || prev.positions !== cur.positions || prev.newsAt !== cur.newsAt || prev.thesis !== cur.thesis || prev.windows !== cur.windows) return null;
  for (const a of cur.held) {
    const [from, to, atr] = [prev.mids[a], cur.mids[a], o.atr[a]];
    if (!from || !to) continue;
    if (atr ? Math.abs(to - from) >= MATERIAL_ATR * atr : (Math.abs(to - from) / from) * 100 >= o.movePct) return null;
  }
  return `no material change since ${hhmm(prev.at)}`;
}

/** The last evaluation's fingerprint, persisted so a restart can tell its state is unchanged. */
export function createFingerprintStore(file: string | null) {
  let fp: Fingerprint | null = readState(file, (raw) => (raw && typeof raw === "object" && typeof (raw as Fingerprint).at === "number" ? (raw as Fingerprint) : null)).value;
  return { get: () => fp, set(next: Fingerprint) { fp = next; try { if (file) writeAtomic(file, JSON.stringify(next)); } catch (e) { console.error("could not save the last evaluation:", (e as Error).message); } } };
}
