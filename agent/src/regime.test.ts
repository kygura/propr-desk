import { expect, test } from "bun:test";
import type { EventRec } from "./events";
import { anyActive, regimeLine, regimes } from "./regime";

const at = (iso: string) => Date.parse(iso + "Z");
const r = (iso: string, events: EventRec[] = []) => regimes(at(iso), events);
const ev = (t: string, markets: string): EventRec => ({ t: at(t), name: "X", markets, pre: false, post: false });

test("US cash session (08:00-16:25 NY in winter, with the T-90 plan wake) is active for all markets, then quiet", () => {
  expect(r("2026-12-02T12:59")["xyz:CL"]).toBe("quiet");
  expect(r("2026-12-02T13:00")).toMatchObject({ "xyz:SP500": "active", "xyz:CL": "active", "xyz:GOLD": "active" });
  expect(r("2026-12-02T21:10")["xyz:SP500"]).toBe("active"); // the T+10 react wake of the close still runs active
  expect(r("2026-12-02T21:24")["xyz:SP500"]).toBe("active");
  expect(r("2026-12-02T21:25")["xyz:SP500"]).toBe("quiet");
});

test("DST: the same local hours land an hour earlier in UTC in summer", () => {
  expect(r("2026-07-01T11:59")["xyz:SP500"]).toBe("quiet"); // 07:59 NY
  expect(r("2026-07-01T12:00")["xyz:SP500"]).toBe("active"); // 08:00 NY
});

test("Tokyo open is for indices only; London open for all", () => {
  expect(r("2026-12-02T23:00")).toMatchObject({ "xyz:SP500": "active", "xyz:XYZ100": "active", "xyz:GOLD": "quiet", "xyz:CL": "quiet" }); // 08:00 JST, T-60
  expect(r("2026-12-03T01:00")["xyz:SP500"]).toBe("quiet"); // 10:00 JST
  expect(r("2026-12-02T07:00")).toMatchObject({ "xyz:GOLD": "active", "xyz:BRENTOIL": "active" });
  expect(anyActive(r("2026-12-02T03:00"))).toBe(false);
});

test("a scheduled event makes its group active from T-90m to T+60m", () => {
  const oil = [ev("2026-12-02T04:00", "oil")];
  expect(r("2026-12-02T02:29", oil)["xyz:CL"]).toBe("quiet");
  expect(r("2026-12-02T02:30", oil)).toMatchObject({ "xyz:CL": "active", "xyz:BRENTOIL": "active", "xyz:SP500": "quiet" });
  expect(r("2026-12-02T05:00", oil)["xyz:CL"]).toBe("quiet");
  expect(r("2026-12-02T03:00", [ev("2026-12-02T04:00", "all")])["xyz:GOLD"]).toBe("active");
});

test("regimeLine summarizes per group", () => {
  expect(regimeLine(r("2026-12-02T23:00"))).toBe("indices active, gold quiet, oil quiet");
});

import { quietAssets } from "./regime";
test("an asset with a position or a working order is never quiet for triggers", () => {
  const q = r("2026-12-02T03:00");
  expect([...quietAssets(q, [])].sort()).toEqual(["xyz:BRENTOIL", "xyz:CL", "xyz:GOLD", "xyz:SP500", "xyz:XYZ100"]);
  expect(quietAssets(q, [{ asset: "xyz:SP500" }, { asset: "xyz:CL" }]).has("xyz:SP500")).toBe(false);
  expect(quietAssets(r("2026-12-02T14:00"), []).size).toBe(0); // the US session is active everywhere
});

import { justOpened } from "./regime";
test("justOpened: an asset in the 30 minutes after a session T+0 or an event", () => {
  expect([...justOpened(at("2026-12-02T14:40"), [])].sort()).toEqual(["xyz:BRENTOIL", "xyz:CL", "xyz:GOLD", "xyz:SP500", "xyz:XYZ100"]); // 09:40 NY, 10 minutes after the US open
  expect(justOpened(at("2026-12-02T15:10"), []).size).toBe(0);
  expect([...justOpened(at("2026-12-02T03:10"), [ev("2026-12-02T03:00", "oil")])].sort()).toEqual(["xyz:BRENTOIL", "xyz:CL"]);
});
