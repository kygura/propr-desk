import { expect, test } from "bun:test";
import type { Candle } from "../../backend/src/candles";
import { FACTORS, marginQty, narrativeQuote, RR_FACTOR, scoreEntry, scoreTag, sizeFraction, type Claims, type ScoreIn } from "./confidence";
import type { EventRec } from "./events";

const H = 3_600_000, DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 3, 12, 0); // a Thursday noon, in the middle of the sessions
const bar = (t: number, c: number, h = c + 5, l = c - 5): Candle => ({ t, o: c, h, l, c });
/** n closed candles of `step` ms ending before NOW, closes from `from` rising (up) or falling by `by` each. */
const closes = (n: number, step: number, from: number, by: number, over: (i: number) => Partial<Candle> = () => ({})): Candle[] =>
  Array.from({ length: n }, (_, i) => ({ ...bar(Math.floor(NOW / step) * step - (n - i) * step, from + i * by), ...over(i) }));
const up = (step: number) => closes(30, step, 6900, 4); // rising: the last close is above its EMA20
const down = (step: number) => closes(30, step, 7100, -4);
const farUp = (step: number) => closes(30, step, 6000, 4); // far below the 7000 level: never touches it
const farDown = (step: number) => closes(30, step, 6300, -4);
const narrative = "NARRATIVE: indices - rate-cut hopes - steady";
const base: ScoreIn = {
  asset: "xyz:SP500", side: "long", now: NOW, entry: 7000, stop: 6960, tp: 7120, level: 7000, tolerancePct: 0.15, horizonH: 24,
  claims: { level: "thesis 7000", catalyst: "NFP", htf: "up", narrative, rr: "3R" }, thesisText: "## Levels\n| | SP500 |\n|-|-|\n| 61.8% | 7000 |\n",
  closed4h: up(4 * H), closed1d: up(DAY), events: [], digest: `${narrative}\n09:00 FOMC minutes`,
};
const score = (o: Partial<ScoreIn> = {}) => scoreEntry({ ...base, ...o });
const ok = (c: ReturnType<typeof score>) => FACTORS.filter((f) => c.factors[f].ok);

test("a full house: thesis level, a session window today, both timeframes up, a quoted narrative, 3R", () => {
  const c = score();
  expect(c.score).toBe(5);
  expect(ok(c)).toEqual(["level", "catalyst", "htf", "narrative", "rr"]);
  expect(scoreTag(c)).toBe("conf 5/5 (level,catalyst,htf,narrative,rr)");
});

test("level: a THESIS price within tolerance, or a swing touched twice in 4h / 1d; otherwise no point", () => {
  expect(score().factors.level.ok).toBe(true);
  const away = { thesisText: "", closed4h: farUp(4 * H), closed1d: farUp(DAY) };
  expect(score({ ...away }).factors.level.ok).toBe(false); // not in the thesis, not touched
  const twice4h = farUp(4 * H).map((k, i) => (i === 25 || i === 28 ? { ...k, h: 7001 } : k)); // two 4h candles reached 7001
  const c = score({ ...away, closed4h: twice4h });
  expect(c.factors.level.ok).toBe(true);
  expect(c.factors.level.why).toContain("touched 2x in the last 20 4h candles");
  const once = farUp(4 * H).map((k, i) => (i === 25 ? { ...k, h: 7001 } : k));
  expect(score({ ...away, closed4h: once }).factors.level.ok).toBe(false); // one touch is not enough
  const twice1d = farUp(DAY).map((k, i) => (i === 22 || i === 27 ? { ...k, l: 6999 } : k));
  expect(score({ ...away, closed1d: twice1d }).factors.level.why).toContain("daily candles");
  const old = farUp(4 * H).map((k, i) => (i === 2 || i === 4 ? { ...k, h: 7001 } : k)); // touched, but 25+ bars ago: outside the last 20
  expect(score({ ...away, closed4h: old }).factors.level.ok).toBe(false);
});

test("level works the same for a short at a resistance", () => {
  const c = score({ side: "short", entry: 7100, stop: 7140, tp: 6980, level: 7100, thesisText: "| R | 7101 |" });
  expect(c.factors.level.ok).toBe(true);
});

test("catalyst: a known event of the asset's group inside the horizon, or a session window that moves the asset", () => {
  const ev = (t: number, markets = "indices"): EventRec => ({ t, name: "NFP", markets, pre: false, post: false });
  const onlyEvent = (events: EventRec[], o: Partial<ScoreIn> = {}) => score({ events, horizonH: 3, now: Date.UTC(2026, 11, 5, 21, 30), ...o }); // Friday night: no session window within 3h
  expect(onlyEvent([]).factors.catalyst.ok).toBe(false);
  expect(onlyEvent([ev(Date.UTC(2026, 11, 5, 22, 30))]).factors.catalyst.why).toBe("event NFP");
  expect(onlyEvent([ev(Date.UTC(2026, 11, 5, 22, 30), "oil")]).factors.catalyst.ok).toBe(false); // wrong group
  expect(onlyEvent([ev(Date.UTC(2026, 11, 5, 22, 30), "all markets")]).factors.catalyst.ok).toBe(false); // it has to name the group
  expect(onlyEvent([ev(Date.UTC(2026, 11, 5, 22, 30), "indices, oil")], { asset: "xyz:CL", entry: 60, stop: 59, tp: 63, level: 60 }).factors.catalyst.ok).toBe(true);
  expect(onlyEvent([ev(Date.UTC(2026, 11, 5, 22, 30), "indices, gold")], { asset: "xyz:BRENTOIL", entry: 64, stop: 63, tp: 67, level: 64 }).factors.catalyst.ok).toBe(false);
  expect(onlyEvent([ev(Date.UTC(2026, 11, 6, 3, 0))]).factors.catalyst.ok).toBe(false); // beyond the horizon
  expect(onlyEvent([ev(Date.UTC(2026, 11, 5, 20, 0))]).factors.catalyst.ok).toBe(false); // already past
  expect(score({ horizonH: 12 }).factors.catalyst.why).toContain("session window"); // a weekday has windows
});

test("catalyst: a crude-only or Tokyo-only window does not count for the other markets", () => {
  const at = Date.UTC(2026, 11, 3, 15, 0); // after the US open, before the MOC window: NYMEX settlement was 19:30Z
  const gold = score({ asset: "xyz:GOLD", now: at, horizonH: 1, entry: 4000 });
  expect(gold.factors.catalyst.ok).toBe(false); // nothing in the next hour for gold: the 19:30Z settlement is crude only
  const wti = score({ asset: "xyz:CL", now: Date.UTC(2026, 11, 3, 19, 0), horizonH: 1 });
  expect(wti.factors.catalyst.why).toContain("NYMEX crude settlement");
  const tokyo = score({ asset: "xyz:XYZ100", now: Date.UTC(2026, 11, 3, 23, 30), horizonH: 1 });
  expect(tokyo.factors.catalyst.why).toContain("Tokyo open");
  expect(score({ asset: "xyz:CL", now: Date.UTC(2026, 11, 3, 23, 30), horizonH: 1 }).factors.catalyst.ok).toBe(false); // Tokyo is indices only
});

test("htf: the 4h AND the 1d close on the side's side of their EMA20, long and short", () => {
  expect(score().factors.htf.ok).toBe(true);
  expect(score({ side: "short", entry: 7000, stop: 7040, tp: 6880, closed4h: down(4 * H), closed1d: down(DAY) }).factors.htf.ok).toBe(true);
  expect(score({ closed1d: down(DAY) }).factors.htf.ok).toBe(false); // 4h up, 1d down
  expect(score({ closed4h: down(4 * H) }).factors.htf.ok).toBe(false);
  expect(score({ side: "short", entry: 7000, stop: 7040, tp: 6880 }).factors.htf.ok).toBe(false); // both up, a short
  expect(score({ closed1d: up(DAY).slice(-10) }).factors.htf.why).toContain("fewer than 20 closed candles");
});

test("narrative: a quote of at least 25 characters of a current NARRATIVE line counts; the label, short snippets, invented text and other lines do not", () => {
  const q = (narr: string, o: Partial<ScoreIn> = {}) => score({ claims: { ...base.claims, narrative: narr }, ...o }).factors.narrative.ok;
  expect(q(narrative)).toBe(true); // the whole line, label included
  expect(q("indices - rate-cut hopes - steady")).toBe(true); // 32 characters of the body
  expect(q("rate-cut hopes - steady")).toBe(false); // 23: under 25
  expect(q("rate-cut hopes - steady!!")).toBe(false); // not in the line
  expect(q("NARRATIVE: indices - rate-cut hopes - fading")).toBe(false); // another status
  for (const quote of ["", "   ", "NARRATIVE:", "narrative:   ", "NARRATIVE: indices -", "NARRATIVE: indices - rate-cut", "NARRATIVE: gold - safe haven - strengthening", "FOMC minutes", "09:00 FOMC minutes hawkish"]) expect(q(quote)).toBe(false);
  expect(q("NARRATIVE:" + " ".repeat(40))).toBe(false); // padding is not a quote
  expect(q("NARRATIVE:   indices   -   rate-cut   hopes   -   steady")).toBe(true); // spacing is normalized ...
  expect(q("narrative: INDICES - Rate-Cut Hopes - STEADY")).toBe(true); // ... and so is case
  expect(score({ digest: null }).factors.narrative.ok).toBe(false);
});

test("narrative: the line's group must be the asset's group (indices / gold / oil)", () => {
  const digest = ["NARRATIVE: indices - rate-cut hopes - steady", "NARRATIVE: gold - real yields falling - strengthening", "NARRATIVE: oil - opec cut talk - fading"].join("\n");
  const q = (asset: ScoreIn["asset"], narr: string) => score({ asset, digest, claims: { ...base.claims, narrative: narr } }).factors.narrative;
  expect(q("xyz:SP500", "indices - rate-cut hopes - steady").ok).toBe(true);
  expect(q("xyz:XYZ100", "indices - rate-cut hopes - steady").ok).toBe(true);
  expect(q("xyz:GOLD", "indices - rate-cut hopes - steady").ok).toBe(false); // an indices line does not back gold
  expect(q("xyz:GOLD", "gold - real yields falling - strengthening").ok).toBe(true);
  expect(q("xyz:CL", "gold - real yields falling - strengthening").ok).toBe(false);
  expect(q("xyz:BRENTOIL", "oil - opec cut talk - fading").ok).toBe(true);
  expect(q("xyz:CL", "oil - opec cut talk - fading").ok).toBe(true);
  expect(q("xyz:SP500", "oil - opec cut talk - fading").why).toContain("indices NARRATIVE line");
  expect(narrativeQuote(`x\n${narrative}`, narrative)).toBe(narrative); // without an asset: any group
  expect(narrativeQuote("a NARRATIVE: not at line start - x - y", "NARRATIVE: not at line start")).toBeNull();
});

test("the model's other claims do not matter: the code decides level, catalyst, htf and rr", () => {
  const c = score({ claims: { level: "", catalyst: "", htf: "", narrative, rr: "" } });
  expect(ok(c)).toEqual(["level", "catalyst", "htf", "narrative", "rr"]);
  const liar = score({ thesisText: "", closed4h: farDown(4 * H), closed1d: farDown(DAY), tp: 7040, claims: { level: "strong", catalyst: "big", htf: "up", narrative, rr: "4R" } });
  expect(ok(liar)).toEqual(["catalyst", "narrative"]); // no level, htf down, 1R: only what the code can verify and the quote earn points
});

test("rr: reward:risk of at least 3, long and short", () => {
  expect(score({ tp: 7120 }).factors.rr.ok).toBe(true); // 120 / 40
  expect(score({ tp: 7119 }).factors.rr.ok).toBe(false);
  expect(RR_FACTOR).toBe(3);
  expect(score({ side: "short", entry: 7000, stop: 7040, tp: 6880 }).factors.rr.ok).toBe(true);
  expect(score({ side: "short", entry: 7000, stop: 7040, tp: 6890 }).factors.rr.ok).toBe(false);
});

test("the score counts the points: any subset, 0 to 5", () => {
  expect(score({ thesisText: "", closed4h: farDown(4 * H), closed1d: farDown(DAY), tp: 7040, claims: { ...base.claims, narrative: "" }, horizonH: 1, now: Date.UTC(2026, 11, 5, 21, 30) }).score).toBe(0);
  expect(score({ tp: 7040 }).score).toBe(4); // everything but reward:risk
});

test("size: the percent for 3, 4 and 5; below 3 it scales down from the 3's; the margin quantity rounds down to the tick", () => {
  const map = { 3: 60, 4: 80, 5: 100 };
  expect([5, 4, 3].map((s) => sizeFraction(s, map))).toEqual([1, 0.8, 0.6]);
  expect([2, 1, 0].map((s) => sizeFraction(s, map))).toEqual([0.4, 0.2, 0]);
  expect(sizeFraction(4, { 3: 50, 4: 70, 5: 90 })).toBe(0.7);
  // 50k balance, 10k margin used, 80% cap: 30k of room x 40x / 7000 = 171.428 -> 171.428 at 3 decimals
  expect(marginQty(50_000, 10_000, 0.8, 40, 7000, 3)).toBe(171.428);
  expect(marginQty(50_000, 45_000, 0.8, 40, 7000, 3)).toBe(0); // no room
  expect(marginQty(50_000, 10_000, 0.8, 40, 7000, 0)).toBe(171);
});
