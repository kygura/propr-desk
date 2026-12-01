import { ASSET_LIST, idOf } from "../../backend/src/assets.js";
import { bracketError, bracketSchema, qtyError } from "../../backend/src/schema.js";
import type { BracketArgs, Position } from "../../client/src/index.js";
import { stopOnWrongSide } from "../../frontend/src/qty.js";

export { idOf, labelOf } from "../../backend/src/assets.js";
/** The display labels in registry order. */
export type Label = string;
export const LABELS = ASSET_LIST.map((a) => a.label);
/** The label after `label`, wrapping around: what the "a" key cycles through. */
export const nextLabel = (label: Label): Label => LABELS[(LABELS.indexOf(label) + 1) % LABELS.length]!;

export const num = (s: string): number => (s.trim() === "" ? NaN : Number(s));
export const money = (n: number, dp = 2): string =>
  Number.isFinite(n) ? n.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp }) : "-";
export const signed = (n: number, dp = 2): string => (Number.isFinite(n) ? (n > 0 ? "+" : "") + money(n, dp) : "-");

export const FIELDS = ["quantity", "entry", "stop", "tp", "note"] as const;
export type Field = (typeof FIELDS)[number];
export interface Ticket { label: Label; side: "long" | "short"; quantity: string; entry: string; stop: string; tp: string; note: string }
export const emptyTicket = (): Ticket => ({ label: "SP500", side: "long", quantity: "", entry: "", stop: "", tp: "", note: "" });

export interface Preview {
  ref: number; notional: number; risk: number; reward: number; r: number;
  /** Ready to send when set; otherwise `error` says why (empty while the form is merely incomplete). */
  body?: BracketArgs;
  error: string;
}

/** Live numbers for the ticket, validated with the backend's own schema and checks. */
export function preview(t: Ticket, mid: number | undefined): Preview {
  const asset = idOf(t.label);
  const quantity = num(t.quantity), stop = num(t.stop), takeProfit = num(t.tp);
  const ref = t.entry.trim() ? num(t.entry) : (mid ?? NaN);
  const risk = Math.abs(ref - stop) * quantity;
  const reward = Math.abs(takeProfit - ref) * quantity;
  const out = { ref, notional: quantity * ref, risk, reward, r: risk > 0 ? reward / risk : NaN };
  if ([quantity, stop, takeProfit, ref].some((n) => !(n > 0))) return { ...out, error: "" };

  const body: BracketArgs = {
    asset, side: t.side, quantity, stop, takeProfit,
    ...(t.entry.trim() && { entryPrice: num(t.entry) }),
    ...(t.note.trim() && { note: t.note.trim() }),
  };
  const parsed = bracketSchema.safeParse(body);
  const error = qtyError(asset, quantity) ?? bracketError(t.side, ref, stop, takeProfit) ?? (t.entry.trim() ? null : "Entry limit price required: opening orders are limits") ?? (parsed.success ? null : parsed.error.issues[0]!.message);
  return error ? { ...out, error } : { ...out, body, error: "" };
}

/** Why a new stop can't be placed (null = fine). Mirrors the server's trigger check. */
export function stopError(p: Pick<Position, "positionSide">, trigger: number, mid: number | undefined): string | null {
  if (!(trigger > 0)) return "Enter a stop price";
  return stopOnWrongSide(p.positionSide, trigger, mid)
    ? `${p.positionSide === "long" ? "Long stop must be below" : "Short stop must be above"} the mid ${mid}`
    : null;
}

/** The slice of `list` (at most `max` rows) that keeps `sel` in view. */
export function windowed<T>(list: T[], sel: number, max: number): { rows: T[]; start: number } {
  const n = Math.max(1, max);
  const start = Math.max(0, Math.min(sel - Math.floor(n / 2), list.length - n));
  return { rows: list.slice(start, start + n), start };
}
