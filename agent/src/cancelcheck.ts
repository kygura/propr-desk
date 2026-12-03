import { z } from "zod";
import { ASSETS, isAsset } from "../../backend/src/assets.js";

/** The typed grounds for cancelling a resting entry order: code checks what it can, a reviewer model gets the rest. */
export const cancelGrounds = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("invalidation_hit"), level: z.number().positive() }),
  z.object({ kind: z.literal("stale_distance") }),
  z.object({ kind: z.literal("higher_rung_setup"), asset: z.string().max(40), rung: z.number().int().min(1).max(5) }),
  z.object({ kind: z.literal("narrative_flip"), quote: z.string().max(200) }),
  z.object({ kind: z.literal("other"), text: z.string().max(300) }),
]);
export type CancelGrounds = z.infer<typeof cancelGrounds>;

export interface CancelCtx {
  order: { asset: string; side: "long" | "short"; price: number; rung: number | null };
  mid: number | undefined;
  maxEntryDistancePct: number | undefined;
  digest: string | null;
  thesis: string;
}

export interface Verification { verified: boolean; detail: string }

const THESIS_TOL = 0.001; // a level counts as written in the thesis when within 0.1% of a number there
const isIndex = (asset: string) => isAsset(asset) && ASSETS[asset].group === "indices";
const squash = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const numbersIn = (text: string) => (text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => Number(n.replace(/,/g, ""))).filter(Number.isFinite);

/** The NARRATIVE lines of a news digest. */
export const narrativeLines = (digest: string | null): string[] => (digest ?? "").split("\n").map((l) => l.trim()).filter((l) => l.startsWith("NARRATIVE:"));

/** Whether the order's own data and the live inputs back the stated grounds. Unverified is not a refusal: the reviewer decides. */
export function verifyGrounds(g: CancelGrounds, ctx: CancelCtx): Verification {
  const { order: o, mid } = ctx, no = (detail: string): Verification => ({ verified: false, detail }), yes = (detail: string): Verification => ({ verified: true, detail });
  switch (g.kind) {
    case "invalidation_hit": {
      if (mid === undefined || !Number.isFinite(mid)) return no("no live mid to compare with the level");
      const crossed = o.side === "long" ? mid < g.level : mid > g.level;
      if (!crossed) return no(`mid ${mid} has not traded ${o.side === "long" ? "below" : "above"} the level ${g.level}, so a ${o.side} entry is not invalidated by it`);
      const inThesis = numbersIn(ctx.thesis).some((n) => Math.abs(n - g.level) / g.level <= THESIS_TOL);
      const beyondOwn = o.side === "long" ? g.level < o.price : g.level > o.price;
      if (inThesis) return yes(`mid ${mid} is ${o.side === "long" ? "below" : "above"} the level ${g.level}, which is written in the thesis`);
      if (beyondOwn) return yes(`mid ${mid} is ${o.side === "long" ? "below" : "above"} the level ${g.level}, which lies beyond the order's own price ${o.price} on the losing side`);
      return no(`mid ${mid} is ${o.side === "long" ? "below" : "above"} the level ${g.level}, but that level is not in the thesis and lies inside the order's own price ${o.price}`);
    }
    case "stale_distance": {
      if (mid === undefined || !Number.isFinite(mid) || mid <= 0) return no("no live mid to measure the distance");
      if (ctx.maxEntryDistancePct === undefined) return no("no maxEntryDistancePct setting to compare with");
      const dist = (Math.abs(o.price - mid) / mid) * 100;
      return dist > ctx.maxEntryDistancePct ? yes(`the order at ${o.price} is ${+dist.toFixed(3)}% from the mid ${mid}, over the ${ctx.maxEntryDistancePct}% limit`) : no(`the order at ${o.price} is ${+dist.toFixed(3)}% from the mid ${mid}, within the ${ctx.maxEntryDistancePct}% limit`);
    }
    case "higher_rung_setup": {
      if (o.rung === null) return no("the order has no recorded rung to compare with");
      if (isIndex(o.asset) && !isIndex(g.asset)) return no(`${o.asset} is an index order and ${g.asset} is not an index: an index entry is not given up for another market on a rung alone`);
      // the setup's rung is the model's own claim (code picks a rung only when the entry is placed, and margin reclaim then frees margin by itself), so the reviewer judges it
      return no(g.rung > o.rung ? `claimed rung ${g.rung} on ${g.asset} is above this order's rung ${o.rung}, but the claim is not computed by code` : `the claimed rung ${g.rung} is not above this order's rung ${o.rung}`);
    }
    case "narrative_flip": {
      const quote = squash(g.quote);
      if (!quote) return no("the quote is empty");
      const group = isAsset(o.asset) ? ASSETS[o.asset].group : null;
      const line = narrativeLines(ctx.digest).find((l) => squash(l).includes(quote) && (group === null || squash(l.slice("NARRATIVE:".length).split(" - ")[0] ?? "") === group));
      if (!line) return no("the quote is not in a NARRATIVE line of the digest for this order's group");
      const status = squash(line.split(" - ").at(-1) ?? "");
      return status.includes("flipped") ? yes(`the digest line says the theme flipped: ${line}`) : no(`the digest line does not say flipped (status "${status}"): ${line}`);
    }
    case "other":
      return no("free-text grounds cannot be checked by code");
  }
}

/** The text the cancel reviewer reads. */
export function reviewInput(a: { order: CancelCtx["order"]; mid: number | undefined; grounds: CancelGrounds | undefined; detail: string; reason: string; thesis: string; digest: string | null }): string {
  const { order: o, mid } = a, dist = mid !== undefined && mid > 0 ? `${+((Math.abs(o.price - mid) / mid) * 100).toFixed(3)}%` : "unknown";
  const narr = narrativeLines(a.digest);
  return [
    `Order: ${o.asset} ${o.side} resting entry at ${o.price}, rung ${o.rung ?? "none recorded"}`,
    `Mid: ${mid ?? "unknown"}; distance from the mid: ${dist}`,
    `Grounds given: ${JSON.stringify(a.grounds ?? null)}`,
    `Code check: unverified (${a.detail})`,
    `Reason text: ${a.reason}`,
    `Thesis (may be cut):\n${a.thesis.slice(0, 3000) || "(none)"}`,
    `NARRATIVE lines of the news digest:\n${narr.length ? narr.join("\n") : "(none)"}`,
  ].join("\n\n");
}

const verdictShape = z.object({ verdict: z.enum(["valid", "invalid"]), objection: z.string().optional() });

/** The reviewer's JSON verdict; null when the text holds no readable one. */
export function parseVerdict(text: string): { verdict: "valid" | "invalid"; objection: string } | null {
  const i = text.indexOf("{"), j = text.lastIndexOf("}");
  if (i < 0 || j < i) return null;
  try {
    const r = verdictShape.safeParse(JSON.parse(text.slice(i, j + 1)));
    return r.success ? { verdict: r.data.verdict, objection: (r.data.objection ?? "").slice(0, 300) } : null;
  } catch {
    return null;
  }
}
