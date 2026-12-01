import { ASSET_LIST, type AssetId } from "../../backend/src/assets.js";
import type { Level, Mids } from "./wake.js";

const ALIAS = new Map<string, AssetId>(ASSET_LIST.flatMap((a) => [[a.id.slice(4).toUpperCase(), a.id], [a.label.toUpperCase(), a.id]] as const));

/**
 * The prices of the thesis Levels table: a markdown table whose header names markets (SP500, XYZ100 / NASDAQ, GOLD, CL / WTI, BRENTOIL / BRENT) in its columns;
 * every number in a cell under such a column and within ±25% of that asset's current mid (no mid: skipped) is a level ("7398-7437" gives both edges, "27,350" has its thousands comma). Cells and tables that do not parse are skipped.
 */
export function thesisLevels(text: string, mids: Mids): Level[] {
  const out = new Map<string, Level>();
  let cols: (AssetId | undefined)[] | null = null;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("|")) { cols = null; continue; }
    if (/^[\s|:-]+$/.test(t)) continue; // the |-|-| separator
    const cells = t.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    const head = cells.map((c) => ALIAS.get(c.toUpperCase().replace(/^XYZ:/, "")));
    if (!cols) { if (head.some(Boolean)) cols = head; continue; }
    cells.forEach((c, i) => {
      const asset = cols![i];
      if (!asset) return;
      for (const m of c.replace(/\d+(?:\.\d+)?%/g, "").matchAll(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g)) {
        const px = Number(m[0].replace(/,/g, ""));
        const mid = mids[asset];
        if (mid && Math.abs(px - mid) <= 0.25 * mid) out.set(`${asset}|${px}`, { asset, px, kind: "thesis" });
      }
    });
  }
  return [...out.values()];
}

/** "Within reach this session": about 2 x the 1h ATR x sqrt(hours) of price, over a burst of REACH_HOURS after the open (a rough range, not a forecast). */
export const REACH_HOURS = 2;
export const reachAtr = (hours = REACH_HOURS) => 2 * Math.sqrt(hours);

/** Compact line of the levels within reach of the price, nearest first, with the distance in 1h ATRs and whether an order or stop rests there. Null when none. */
export function levelsInReach(levels: Level[], mids: Mids, atr: Record<string, number | null | undefined>, label: (asset: string) => string, max = 8): string | null {
  const reach = reachAtr();
  const rows = levels.flatMap((l) => {
    const [mid, a] = [mids[l.asset], atr[l.asset]];
    if (!mid || !a || Math.abs(l.px - mid) / a > reach) return [];
    const rests = l.kind !== "thesis" || levels.some((o) => o.asset === l.asset && o.kind !== "thesis" && Math.abs(o.px - l.px) <= 0.1 * a);
    return [{ asset: l.asset, px: l.px, d: Math.abs(l.px - mid) / a, text: `${label(l.asset)} ${l.px} ${l.kind ?? "order"}${l.kind === "thesis" && rests ? "+order" : ""} ${(Math.abs(l.px - mid) / a).toFixed(1)}ATR ${l.px > mid ? "above" : "below"}` }];
  });
  const seen = new Set<string>();
  const top = rows.sort((x, y) => x.d - y.d).filter((r) => !seen.has(r.text) && seen.add(r.text)).slice(0, max);
  return top.length ? `levels in reach this session (<=${reach.toFixed(1)} x 1h ATR; +order = an order or stop rests there): ${top.map((r) => r.text).join("; ")}` : null;
}
