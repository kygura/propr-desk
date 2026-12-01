import { Box, Text, useApp, useInput, useWindowSize } from "ink";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AGGRESSIVENESS, CONFIG_BOUNDS, DECIDER_EFFORTS, DECIDER_MODELS } from "../../backend/src/limits.js";
import { accountEquity } from "../../backend/src/account.js";
import type { AssetId } from "../../backend/src/assets.js";
import { leverageError } from "../../backend/src/schema.js";
import { leverageOk, type AgentView, type DeskClient, type LeverageInfo, MutationResult, Order, Position, State } from "../../client/src/index.js";
import { ago, health, todayCost } from "../../frontend/src/agent-lib.js";
import { closeQty, decimalsOf } from "../../frontend/src/qty.js";
import { emptyTicket, FIELDS, idOf, labelOf, LABELS, money, nextLabel, num, preview, signed, stopError, windowed, type Field, type Label, type Ticket } from "./lib.js";

const REFRESH_MS = 5_000;
const FLASH_MS = 700;
const TOAST_MS = 3_000;
const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pnlColor = (n: number) => (n > 0 ? "green" : n < 0 ? "red" : undefined);

type Panel = "positions" | "orders";
type Mode =
  | { k: "nav" }
  | { k: "ticket"; t: Ticket; field: Field }
  | { k: "stop"; p: Position; text: string }
  | { k: "set"; key: SettingKey; text: string } // a numeric agent setting
  | { k: "lev"; target: boolean; label: Label; text: string } // target = the agent's target leverage, else an asset's real one
  | { k: "confirm"; prompt: string; run: () => Promise<MutationResult> }
  | { k: "aconfirm"; label: string; prompt: string; run: () => Promise<unknown> }; // agent controls: nothing to format, just done / failed
const SETTINGS = { n: ["newsEveryMinutes", "News search every (min)"], s: ["staleSetupHours", "Stale entry after (h)"], e: ["maxEntryDistancePct", "Max entry distance (%)"], b: ["dailyBudgetUsd", "Daily LLM budget ($)"], h: ["maxQuietHours", "Max quiet hours"], c: ["softPersist", "Soft trigger persists (wakes)"], k: ["softCooldownMin", "Soft trigger cooldown (min)"], x: ["maxEscalationsPerHour", "Max escalations per hour"], i: ["minEntryOffsetPct", "Min entry offset from mid (%)"], l: ["levelTolerancePct", "Level tolerance (%)"], o: ["minStopAtr", "Min stop (x 4h ATR)"], u: ["minRR", "Min reward:risk"], y: ["maxNewEntriesPerDay", "Max new entries per day"], z: ["reentryCooldownMin", "Re-entry cooldown (min)"], C: ["minConfidence", "Min confidence score (0-5)"], H: ["catalystHorizonH", "Catalyst horizon (h)"], G: ["moveAtr", "Wake on move (x 1h ATR)"], P: ["approachAtr", "Wake on level approach (x 1h ATR)"], A: ["activeTickSeconds", "Tick every, active regime (s)"], Q: ["quietTickSeconds", "Tick every, quiet regime (s)"], I: ["maxIdleMin", "Max idle between LLM ticks (min)"], S: ["chaseMaxSlipPct", "Chase: limit through the mid (%)"], X: ["chaseMaxPct", "Chase: abandon after a run of (%)"], T: ["chaseMaxMin", "Chase: abandon after (min)"] } as const;
/** The share (%) of the margin-allowed size at confidence 3, 4 and 5: keys 3, 4, 5 in the agent view. */
const SIZE_KEYS = { 3: "size3", 4: "size4", 5: "size5" } as const;
type SettingKey = (typeof SETTINGS)[keyof typeof SETTINGS][0] | (typeof SIZE_KEYS)[3 | 4 | 5];
interface Toast { text: string; err: boolean; dim: boolean }

function Spinner() {
  const [i, setI] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setI((n) => (n + 1) % FRAMES.length), 80);
    return () => clearInterval(t);
  }, []);
  return <Text color="cyan">{FRAMES[i]}</Text>;
}

const cell = (s: string | undefined, w: number, right = false) => {
  const v = (s ?? "-").slice(0, w - 1);
  return right ? v.padStart(w - 1) + " " : v.padEnd(w);
};
const TYPE: Record<string, string> = { stop_market: "stop", take_profit_market: "tp", market: "market", limit: "limit" };

function Title({ text, focused, extra }: { text: string; focused: boolean; extra?: string }) {
  return (
    <Box>
      <Text bold color={focused ? "cyan" : undefined} dimColor={!focused}>{focused ? "▌" : " "}{text}</Text>
      {extra && <Text dimColor> {extra}</Text>}
    </Box>
  );
}

export function App({ client }: { client: DeskClient }) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [state, setState] = useState<State | null>(null);
  const [levs, setLevs] = useState<LeverageInfo[]>([]);
  const [error, setError] = useState("");
  const [updated, setUpdated] = useState("");
  const [busy, setBusy] = useState(0);
  const [toast, setToast] = useState<Toast | null>(null);
  const [mode, setMode] = useState<Mode>({ k: "nav" });
  const [help, setHelp] = useState(false);
  const [panel, setPanel] = useState<Panel>("positions");
  const [view, setView] = useState<"desk" | "agent">("desk");
  const [agent, setAgent] = useState<AgentView | null>(null);
  const [agentError, setAgentError] = useState("");
  const [sel, setSel] = useState({ positions: 0, orders: 0 });
  const [dirs, setDirs] = useState<Record<string, 1 | -1>>({}); // last tick direction per asset
  const [flash, setFlash] = useState<Record<string, boolean>>({});
  const prevMids = useRef<Record<string, number>>({});
  const refreshing = useRef(false);
  const mutating = useRef(false);
  const toastTimers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const track = async <T,>(fn: () => Promise<T>): Promise<T> => {
    setBusy((n) => n + 1);
    try {
      return await fn();
    } finally {
      setBusy((n) => n - 1);
    }
  };

  const say = useCallback((text: string, err = false) => {
    toastTimers.current.forEach(clearTimeout);
    setToast({ text, err, dim: false });
    toastTimers.current = [
      setTimeout(() => setToast((t) => t && { ...t, dim: true }), TOAST_MS - 1000),
      setTimeout(() => setToast(null), TOAST_MS),
    ];
  }, []);

  // Previous data stays on screen while a refresh runs; a failed refresh only sets the error line.
  const refresh = useCallback(async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    setBusy((n) => n + 1);
    try {
      const [s, l] = await Promise.all([client.state(), client.leverage().then((r) => r.filter(leverageOk)).catch(() => null)]);
      if (l) setLevs(l);
      const moved: Record<string, 1 | -1> = {};
      for (const [a, m] of Object.entries(s.mids)) {
        const old = prevMids.current[a];
        if (old !== undefined && m !== old) moved[a] = m > old ? 1 : -1;
      }
      prevMids.current = s.mids;
      if (Object.keys(moved).length) {
        setDirs((d) => ({ ...d, ...moved }));
        setFlash(Object.fromEntries(Object.keys(moved).map((a) => [a, true])));
        setTimeout(() => setFlash({}), FLASH_MS);
      }
      setState(s);
      setError("");
      setUpdated(new Date().toLocaleTimeString("en-GB"));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      refreshing.current = false;
      setBusy((n) => n - 1);
    }
  }, [client]);

  const refreshAgent = useCallback(async () => {
    try {
      setAgent(await client.agent());
      setAgentError("");
    } catch (e) {
      setAgentError(errMsg(e));
    }
  }, [client]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    if (view !== "agent") return;
    refreshAgent();
    const t = setInterval(refreshAgent, REFRESH_MS);
    return () => clearInterval(t);
  }, [view, refreshAgent]);

  const positions = state?.positions ?? [];
  const orders = state?.orders ?? [];
  const pSel = Math.min(sel.positions, Math.max(0, positions.length - 1));
  const oSel = Math.min(sel.orders, Math.max(0, orders.length - 1));

  async function act(label: string, fn: () => Promise<MutationResult>): Promise<boolean> {
    if (mutating.current) return false;
    mutating.current = true;
    try {
      const r = await track(fn);
      const warn = r.warning ?? (r.failed?.length ? `${r.failed.length} cancel(s) failed` : "");
      say(`${label}: done${r.cancelled?.length ? `, cancelled ${r.cancelled.length}` : ""}${warn ? ` (warning: ${warn})` : ""}`, !!warn);
      refresh();
      return true;
    } catch (e) {
      say(`${label} failed: ${errMsg(e)}`, true);
      return false;
    } finally {
      mutating.current = false;
    }
  }

  async function agentAct(label: string, fn: () => Promise<unknown>) {
    try {
      await track(fn);
      say(`${label}: done`);
    } catch (e) {
      say(`${label} failed: ${errMsg(e)}`, true);
    }
    refreshAgent();
  }

  const base = (p: Position) => ({ positionId: p.positionId, asset: p.asset as AssetId, positionSide: p.positionSide });

  useInput((input, key) => {
    if (help) return setHelp(false);

    if (mode.k === "confirm" || mode.k === "aconfirm") {
      const m = mode;
      setMode({ k: "nav" });
      if (input !== "y") say("Cancelled");
      else if (m.k === "confirm") act(m.prompt.split("?")[0]!, m.run);
      else agentAct(m.label, m.run);
      return;
    }

    if (mode.k === "set") {
      if (key.escape) return setMode({ k: "nav" });
      if (key.return) {
        const n = num(mode.text), { key: k } = mode;
        const size = /^size([345])$/.exec(k);
        const { min, max } = size ? { min: 1, max: 100 } : CONFIG_BOUNDS[k as keyof typeof CONFIG_BOUNDS];
        if (!(n >= min && n <= max)) return say(`${k} must be ${min} to ${max}`, true);
        setMode({ k: "nav" });
        const cs = agent?.config.confidenceSize;
        return void agentAct(k, () => client.agentConfig(size ? { confidenceSize: { ...cs!, [Number(size[1])]: n } as NonNullable<typeof cs> } : { [k]: n }));
      }
      if (key.backspace || key.delete) return setMode({ ...mode, text: mode.text.slice(0, -1) });
      if (/^[0-9.]+$/.test(input)) setMode({ ...mode, text: mode.text + input });
      return;
    }

    if (mode.k === "lev") {
      if (key.escape) return setMode({ k: "nav" });
      if (key.return) {
        const n = num(mode.text);
        const bad = leverageError(n, mode.target ? undefined : idOf(mode.label));
        if (bad) return say(bad, true);
        const { target, label } = mode;
        const asset = idOf(label);
        if (!target && positions.some((p) => p.asset === asset)) return say(`${label} has an open position: close it first`, true);
        setMode({ k: "nav" });
        if (target) return void agentAct("Target leverage", () => client.agentConfig({ targetLeverage: n }));
        return setMode({ k: "confirm", prompt: `Set ${label} leverage to ${n}x isolated? (y/n)`, run: () => client.setLeverage({ asset, leverage: n }) });
      }
      if (key.backspace || key.delete) return setMode({ ...mode, text: mode.text.slice(0, -1) });
      if (input === "a" && !mode.target) return setMode({ ...mode, label: nextLabel(mode.label) });
      if (/^[0-9]+$/.test(input)) setMode({ ...mode, text: mode.text + input });
      return;
    }

    if (mode.k === "stop") {
      if (key.escape) return setMode({ k: "nav" });
      if (key.return) {
        const trigger = num(mode.text);
        const bad = stopError(mode.p, trigger, state?.mids[mode.p.asset]);
        if (bad) return say(bad, true);
        const p = mode.p;
        setMode({ k: "nav" });
        act(`Move stop ${labelOf(p.asset)}`, () => client.moveStop({ ...base(p), quantity: Number(p.quantity), triggerPrice: trigger }));
        return;
      }
      if (key.backspace || key.delete) return setMode({ ...mode, text: mode.text.slice(0, -1) });
      if (/^[0-9.]+$/.test(input)) setMode({ ...mode, text: mode.text + input });
      return;
    }

    if (mode.k === "ticket") {
      const { t, field } = mode;
      const mid = state?.mids[idOf(t.label)];
      const move = (d: number) => setMode({ ...mode, field: FIELDS[(FIELDS.indexOf(field) + d + FIELDS.length) % FIELDS.length]! });
      if (key.escape) return setMode({ k: "nav" });
      if (key.return) {
        const p = preview(t, mid);
        if (!p.body) return say(p.error || "Fill quantity, stop and take profit", true);
        const body = p.body;
        setMode({ k: "nav" });
        act(`Bracket ${t.side} ${t.label}`, () => client.bracket(body));
        return;
      }
      if (key.tab && key.shift) return move(-1);
      if (key.tab || key.downArrow) return move(1);
      if (key.upArrow) return move(-1);
      if (key.backspace || key.delete) return setMode({ ...mode, t: { ...t, [field]: t[field].slice(0, -1) } });
      if (!input || key.ctrl || key.meta) return;
      if (field === "note") return setMode({ ...mode, t: { ...t, note: (t.note + input).slice(0, 500) } });
      if (input === "a") return setMode({ ...mode, t: { ...t, label: nextLabel(t.label) } });
      if (input === "l") return setMode({ ...mode, t: { ...t, side: "long" } });
      if (input === "s") return setMode({ ...mode, t: { ...t, side: "short" } });
      if (/^[0-9.]+$/.test(input)) setMode({ ...mode, t: { ...t, [field]: t[field] + input } });
      return;
    }

    // Navigation mode
    const list = panel === "positions" ? positions : orders;
    const step = (d: number) => {
      if (!list.length) return;
      setSel((s) => ({ ...s, [panel]: Math.max(0, Math.min(list.length - 1, (panel === "positions" ? pSel : oSel) + d)) }));
    };
    if (input === "q") return exit();
    if (input === "?") return setHelp(true);
    if (input === "r") {
      void refresh();
      if (view === "agent") void refreshAgent();
      return;
    }
    if (input === "g") return setView(view === "desk" ? "agent" : "desk");
    if (view === "agent") {
      const c = agent?.config;
      if (!c) return;
      if (input === "p") {
        if (c.paused) return setMode({ k: "aconfirm", label: "Resume", prompt: "Resume agent? It may trade on its next tick (y/n)", run: () => client.agentConfig({ paused: false }) });
        return void agentAct("Pause", () => client.agentConfig({ paused: true }));
      }
      if (input === "d") {
        if (c.dryRun) return setMode({ k: "aconfirm", label: "Go live", prompt: "Dry-run OFF: agent places REAL orders (y/n)", run: () => client.agentConfig({ dryRun: false }) });
        return void agentAct("Dry-run on", () => client.agentConfig({ dryRun: true }));
      }
      if (input === "t") return c.paused ? say("Resume first", true) : void agentAct("Tick now", () => client.agentTickNow());
      if (input === "a") return void agentAct("Aggressiveness", () => client.agentConfig({ aggressiveness: AGGRESSIVENESS[(AGGRESSIVENESS.indexOf(c.aggressiveness) + 1) % AGGRESSIVENESS.length]! }));
      const next = <T extends string>(all: readonly T[], cur: T) => all[(all.indexOf(cur) + 1) % all.length]!;
      if (input === "m") return void agentAct("Decider model", () => client.agentConfig({ deciderModel: next(DECIDER_MODELS, c.deciderModel) }));
      if (input === "f") return void agentAct("Decider effort", () => client.agentConfig({ deciderEffort: next(DECIDER_EFFORTS, c.deciderEffort) }));
      if (input === "M") return void agentAct("Web / TUI order rules", () => client.agentConfig({ manualEntryRules: c.manualEntryRules === "strict" ? "structural" : "strict" }));
      if (input === "E") return void agentAct("Entries while quiet", () => client.agentConfig({ quietEntries: !c.quietEntries }));
      if (input === "w") return void agentAct("Manager model", () => client.agentConfig({ managerModel: next(DECIDER_MODELS, c.managerModel) }));
      if (input === "3" || input === "4" || input === "5") return setMode({ k: "set", key: SIZE_KEYS[Number(input) as 3 | 4 | 5], text: String(c.confidenceSize[Number(input) as 3 | 4 | 5]) });
      if (input === "n" || input === "s" || input === "e" || input === "b" || input === "h" || input === "c" || input === "k" || input === "x" || input === "i" || input === "l" || input === "o" || input === "u" || input === "y" || input === "z" || input === "C" || input === "H" || input === "G" || input === "P" || input === "A" || input === "Q" || input === "S" || input === "X" || input === "T" || input === "I") {
        const [key] = SETTINGS[input];
        return setMode({ k: "set", key, text: String(c[key]) });
      }
      if (input === "v") return setMode({ k: "lev", target: true, label: LABELS[0]!, text: String(c.targetLeverage) });
      return;
    }
    if (key.tab) return setPanel(panel === "positions" ? "orders" : "positions");
    if (input === "j" || key.downArrow) return step(1);
    if (input === "k" || key.upArrow) return step(-1);
    if (input === "n") return setMode({ k: "ticket", t: emptyTicket(), field: "quantity" });
    if (input === "v") {
      const label: Label = (panel === "positions" && LABELS.find((l) => idOf(l) === positions[pSel]?.asset)) || LABELS[0]!;
      return setMode({ k: "lev", target: false, label, text: String(levs.find((l) => l.asset === idOf(label))?.leverage ?? "") });
    }

    if (input === "x") {
      const o = orders[oSel];
      if (panel !== "orders") return say("Tab to the orders panel first", true);
      if (!o) return say("No order selected", true);
      return setMode({ k: "confirm", prompt: `Cancel ${labelOf(o.asset)} ${TYPE[o.type] ?? o.type} ${o.triggerPrice ?? o.price ?? ""}? (y/n)`, run: () => client.cancel({ orderId: o.orderId }) });
    }
    if (input === "c" || input === "C" || input === "m") {
      const p = positions[pSel];
      if (panel !== "positions") return say("Tab to the positions panel first", true);
      if (!p) return say("No position selected", true);
      const qty = Number(p.quantity);
      const name = `${labelOf(p.asset)} ${p.positionSide}`;
      if (input === "m") return setMode({ k: "stop", p, text: "" });
      if (input === "C") return setMode({ k: "confirm", prompt: `Close all ${name} (${p.quantity})? (y/n)`, run: () => client.close({ ...base(p), quantity: qty }) });
      const half = closeQty(qty, decimalsOf(p.asset), 0.5);
      if (half <= 0) return say(`${name} is too small to halve`, true);
      void act(`Close 50% ${name}`, () => client.reduce({ ...base(p), quantity: half, type: "market" }));
    }
  });

  const mids = state?.mids ?? {};
  const a = state?.account;
  const wide = columns >= 84;
  const form = mode.k === "ticket" || mode.k === "stop" || mode.k === "lev" || mode.k === "set";
  const formH = mode.k === "ticket" ? 8 : form ? 3 : 0;
  // header 4 + status 1 + footer 1 + two titles and two column headers
  const left = Math.max(2, rows - (4 + 1 + 1 + 4 + formH));
  const pRows = Math.min(Math.max(positions.length, 1), Math.max(1, Math.floor(left / 2)));
  const oRows = Math.min(Math.max(orders.length, 1), Math.max(1, left - pRows));
  const pw = windowed(positions, pSel, pRows);
  const ow = windowed(orders, oSel, oRows);

  if (help) return <Help />;

  return (
    <Box flexDirection="column" width={columns}>
      <Box borderStyle="round" borderColor="gray" paddingX={1} flexDirection="column">
        <Box columnGap={2} flexWrap="wrap">
          <Text><Text dimColor>Equity </Text><Text bold>{money(a ? accountEquity(a) : NaN)}</Text></Text>
          <Text><Text dimColor>uPnL </Text><Text bold color={pnlColor(Number(a?.totalUnrealizedPnl))}>{signed(Number(a?.totalUnrealizedPnl))}</Text></Text>
          <Text><Text dimColor>Free </Text><Text bold>{money(Number(a?.availableBalance))}</Text></Text>
          <Text><Text dimColor>Margin </Text>{money(Number(a?.totalInitialMargin), 0)}</Text>
        </Box>
        <Box columnGap={2} flexWrap="wrap">
          {LABELS.map((label) => {
            const asset = idOf(label);
            const d = dirs[asset];
            const color = d === 1 ? "green" : d === -1 ? "red" : undefined;
            return (
              <Text key={asset}>
                <Text dimColor>{label} </Text>
                <Text bold inverse={!!flash[asset]} color={color}>{money(mids[asset] ?? NaN, 1)}{d === 1 ? " ▲" : d === -1 ? " ▼" : ""}</Text>
                <Text dimColor> {levs.find((l) => l.asset === asset)?.leverage ?? "-"}x{levs.find((l) => l.asset === asset)?.proprLimit != null && ` (Propr ${levs.find((l) => l.asset === asset)!.proprLimit}x)`}</Text>
              </Text>
            );
          })}
          <Box flexGrow={1} justifyContent="flex-end">{busy > 0 ? <Spinner /> : <Text dimColor> </Text>}</Box>
        </Box>
      </Box>

      {mode.k === "ticket" && <TicketForm t={mode.t} field={mode.field} mid={mids[idOf(mode.t.label)]} />}
      {mode.k === "set" && (
        <Box borderStyle="round" borderColor="yellow" paddingX={1} height={3}>
          <Text bold>{Object.values(SETTINGS).find(([k]) => k === mode.key)?.[1] ?? `Size at confidence ${mode.key.slice(4)} (% of margin-allowed)`} </Text><Text inverse>{mode.text || " "}</Text>
          <Text dimColor>  {mode.key in CONFIG_BOUNDS ? `${CONFIG_BOUNDS[mode.key as keyof typeof CONFIG_BOUNDS].min} to ${CONFIG_BOUNDS[mode.key as keyof typeof CONFIG_BOUNDS].max}` : "1 to 100"}</Text>
        </Box>
      )}
      {mode.k === "lev" && <LeverageForm mode={mode} levs={levs} />}
      {mode.k === "stop" && <StopForm p={mode.p} text={mode.text} mid={mids[mode.p.asset]} />}

      {view === "agent" ? <AgentPanel view={agent} error={agentError} rows={rows - 6} levs={levs} state={state} /> : <>
      <Title text="POSITIONS" focused={panel === "positions" && !form} extra={positions.length > pRows ? `${pSel + 1}/${positions.length}` : undefined} />
      <Text dimColor>{"  "}{cell("Asset", 8)}{cell("Side", 6)}{cell("Qty", 10, true)}{cell("Entry", 11, true)}{wide && cell("Mid", 11, true)}{cell("uPnL", 12, true)}{wide && cell("Liq", 11, true)}</Text>
      {!state ? <Text dimColor>  {error ? "Could not load state" : "Loading…"}</Text> : positions.length === 0 ? <Text dimColor>  No open positions</Text> : pw.rows.map((p, i) => {
        const on = panel === "positions" && pw.start + i === pSel && !form;
        const pnl = Number(p.unrealizedPnl);
        return (
          <Text key={p.positionId} wrap="truncate" inverse={on}>
            {on ? "▸ " : "  "}{cell(labelOf(p.asset), 8)}<Text color={p.positionSide === "long" ? "green" : "red"}>{cell(p.positionSide, 6)}</Text>
            {cell(p.quantity, 10, true)}{cell(p.entryPrice, 11, true)}{wide && cell(money(mids[p.asset] ?? NaN, 1), 11, true)}
            <Text color={on ? undefined : pnlColor(pnl)}>{cell(signed(pnl), 12, true)}</Text>{wide && cell(p.liquidationPrice, 11, true)}
          </Text>
        );
      })}

      <Title text="WORKING ORDERS" focused={panel === "orders" && !form} extra={orders.length > oRows ? `${oSel + 1}/${orders.length}` : undefined} />
      <Text dimColor>{"  "}{cell("Asset", 8)}{cell("Type", 8)}{cell("Side", 6)}{cell("Qty", 10, true)}{cell("Price", 11, true)}{cell("Trigger", 11, true)}{wide && cell("Status", 10)}</Text>
      {!state ? null : orders.length === 0 ? <Text dimColor>  No working orders</Text> : ow.rows.map((o: Order, i) => {
        const on = panel === "orders" && ow.start + i === oSel && !form;
        return (
          <Text key={o.orderId} wrap="truncate" inverse={on}>
            {on ? "▸ " : "  "}{cell(labelOf(o.asset), 8)}{cell(TYPE[o.type] ?? o.type, 8)}<Text color={o.positionSide === "long" ? "green" : "red"}>{cell(o.positionSide, 6)}</Text>
            {cell(o.quantity, 10, true)}{cell(o.price, 11, true)}{cell(o.triggerPrice, 11, true)}{wide && cell(o.status, 10)}
          </Text>
        );
      })}
      </>}

      <Box marginTop={0}>
        {mode.k === "confirm" ? <Text color="yellow" bold>{mode.prompt}</Text>
          : toast ? <Text color={toast.err ? "red" : "green"} dimColor={toast.dim}>{toast.text}</Text>
          : error ? <Text color="red" wrap="truncate">Refresh failed: {error}</Text>
          : <Text dimColor>{updated ? `updated ${updated}` : " "}</Text>}
      </Box>
      <Text dimColor wrap="truncate">{footer(mode, columns, view)}</Text>
    </Box>
  );
}

function footer(mode: Mode, columns: number, view: "desk" | "agent"): string {
  if (mode.k === "ticket") return "tab field · a asset · l/s side · enter send · esc cancel";
  if (mode.k === "stop") return "type price · enter move · esc cancel";
  if (mode.k === "set") return "type value · enter save · esc cancel";
  if (mode.k === "lev") return mode.target ? "type leverage · enter save · esc cancel" : "type leverage · a asset · enter set · esc cancel";
  if (mode.k === "confirm" || mode.k === "aconfirm") return "y confirm · any other key cancels";
  if (view === "agent") return "p pause/resume · d dry-run · t tick · v lev · n/s/e/b/h set · a aggr · m/f/w models · M manual · g desk · r ↻ · ? · q";
  return columns >= 80
    ? "j/k move · tab panel · n new · c/C close · m stop · x cancel · v lev · g agent · r ↻ · ? · q"
    : "jk tab n c C m x v g r ? q";
}

const Field_ = ({ name, value, active, hint, w }: { name: string; value: string; active: boolean; hint?: string; w: number }) => (
  <Box width={w}>
    <Text dimColor={!active} bold={active}>{name.padEnd(6)}</Text>
    <Text inverse={active}>{value || (active ? " " : "")}</Text>
    {!value && hint && <Text dimColor>{hint}</Text>}
  </Box>
);

function TicketForm({ t, field, mid }: { t: Ticket; field: Field; mid: number | undefined }) {
  const p = preview(t, mid);
  const long = t.side === "long";
  const fw = 30;
  return (
    <Box borderStyle="round" borderColor={long ? "green" : "red"} paddingX={1} flexDirection="column" height={8}>
      <Box columnGap={2}>
        <Text bold>NEW BRACKET</Text>
        {LABELS.map((l) => <Text key={l} inverse={t.label === l}> {l} </Text>)}
        <Text bold color="green" inverse={long}> LONG </Text>
        <Text bold color="red" inverse={!long}> SHORT </Text>
      </Box>
      <Box><Field_ name="qty" value={t.quantity} active={field === "quantity"} w={fw} /><Field_ name="entry" value={t.entry} active={field === "entry"} hint="limit price" w={fw} /></Box>
      <Box><Field_ name="stop" value={t.stop} active={field === "stop"} w={fw} /><Field_ name="tp" value={t.tp} active={field === "tp"} w={fw} /></Box>
      <Field_ name="note" value={t.note} active={field === "note"} w={fw * 2} />
      <Text>
        <Text dimColor>notional </Text>${money(p.notional, 0)}<Text dimColor>  risk </Text><Text color="red">${money(p.risk, 0)}</Text>
        <Text dimColor>  reward </Text><Text color="green">${money(p.reward, 0)}</Text><Text dimColor>  R </Text>{Number.isFinite(p.r) ? p.r.toFixed(2) : "-"}
        {!t.entry.trim() && <Text dimColor>  @mid {money(mid ?? NaN, 1)}</Text>}
      </Text>
      {p.error ? <Text color="red" wrap="truncate">{p.error}</Text> : <Text dimColor>{field === "note" ? "a/l/s type letters in note" : p.body ? "enter to send" : "fill qty, stop and tp"}</Text>}
    </Box>
  );
}

function StopForm({ p, text, mid }: { p: Position; text: string; mid: number | undefined }) {
  const bad = text ? stopError(p, num(text), mid) : null;
  return (
    <Box borderStyle="round" borderColor="yellow" paddingX={1} height={3}>
      <Text bold>MOVE STOP </Text>
      <Text>{labelOf(p.asset)} {p.positionSide} {p.quantity}  </Text>
      <Text inverse>{text || " "}</Text>
      <Text dimColor>  mid {money(mid ?? NaN, 1)}</Text>
      {bad && <Text color="red">  {bad}</Text>}
    </Box>
  );
}

function LeverageForm({ mode, levs }: { mode: Extract<Mode, { k: "lev" }>; levs: LeverageInfo[] }) {
  const info = levs.find((l) => l.asset === idOf(mode.label));
  const bad = mode.text ? leverageError(num(mode.text), mode.target ? undefined : (idOf(mode.label) as AssetId)) : null;
  return (
    <Box borderStyle="round" borderColor="yellow" paddingX={1} height={3}>
      <Text bold>{mode.target ? "AGENT TARGET LEVERAGE " : `LEVERAGE ${mode.label} `}</Text>
      <Text inverse>{mode.text || " "}</Text><Text>x</Text>
      {!mode.target && <Text dimColor>  now {info ? `${info.leverage}x ${info.marginMode}, max ${info.max}x` : "-"}</Text>}
      {!mode.target && info?.proprLimit != null && <Text dimColor>  Propr limit {info.proprLimit}x{Number(mode.text) > info.proprLimit ? " (above, advisory)" : ""}</Text>}
      {bad && <Text color="red">  {bad}</Text>}
    </Box>
  );
}

function AgentPanel({ view, error, rows, levs, state }: { view: AgentView | null; error: string; rows: number; levs: LeverageInfo[]; state: State | null }) {
  if (!view) return <Text dimColor>{error ? `Could not load agent: ${error}` : "Loading…"}</Text>;
  const { config, status, ticks, stale } = view;
  const limits = levs.flatMap((l) => (l.proprLimit == null ? [] : [l.proprLimit]));
  const levLimit = limits.length ? Math.min(...limits) : null;
  const recent = ticks.slice(0, 5);
  const thesis = (status?.thesis ?? "").split("\n");
  const room = Math.max(3, rows - 14); // status 2, banners 2, two titles, tick header + 5 rows
  const cost = todayCost(ticks);
  const h = health(view);
  return (
    <Box flexDirection="column">
      {status?.conflict && !stale && <Text color="red" bold wrap="truncate">TWO AGENTS: {status.conflict.hosts.join(" + ")} (both pause). Stop one, restart the other.</Text>}
      {h.state === "degraded" && <Text color="yellow" wrap="truncate">Degraded: {h.why}</Text>}
      <Text wrap="truncate">
        <Text color={{ never: "red", stale: "red", degraded: "yellow", live: "green" }[h.state]} bold>● {h.state === "never" ? "never seen" : h.state === "live" ? "live" : h.state.toUpperCase()}</Text>
        {status && <Text>  host <Text bold>{status.host}</Text> v{status.version}  <Text dimColor>beat {ago(status.receivedAt)} ago</Text></Text>}
        {config.paused && <Text color="yellow" bold>  PAUSED</Text>}
        {config.dryRun && <Text color="cyan" bold>  DRY</Text>}
        {status?.budget && <Text color={status.budget.mode === "ok" ? undefined : status.budget.mode === "exhausted" ? "red" : "yellow"}>  ${status.budget.spentUsd.toFixed(2)}/${status.budget.capUsd}{status.budget.mode === "ok" ? "" : ` budget: ${status.budget.mode}`} ({status.budget.screens} screens, {status.budget.escalations} decisions)</Text>}
        <Text dimColor>  {config.deciderModel.replace("claude-", "")}/{config.deciderEffort} mgr {config.managerModel.replace("claude-", "")} · manual {config.manualEntryRules}</Text>
        <Text dimColor>  regime {status?.regime ?? "-"} · quiet entries {config.quietEntries ? "allowed" : "blocked"}</Text>
        <Text dimColor>  target {config.targetLeverage}x{levLimit !== null && config.targetLeverage > levLimit ? ` (above Propr's advisory ${levLimit}x)` : ""} · {config.aggressiveness} · news {config.newsEveryMinutes}m · stale {config.staleSetupHours}h/{config.maxEntryDistancePct}%</Text>
      </Text>
      <Text dimColor wrap="truncate">last tick {status?.lastTick ? `${ago(status.lastTick.at)} ago (${status.lastTick.wake})` : "-"}  today ${cost.usd.toFixed(2)}{cost.partial ? "+" : ""}</Text>
      {(status?.events?.length || status?.sessions?.length) ? (
        <Text dimColor wrap="truncate">
          next {[...(status.events ?? []).slice(0, 2).map((e) => `${e.at.slice(5, 10)} ${e.at.slice(11)} ${e.name}`), ...(status.sessions ?? []).slice(0, 2).map((s) => `${s.at.slice(11)} ${s.name}`)].join(" · ")}
        </Text>
      ) : null}
      {status?.recentEntries?.length ? (
        <Text dimColor wrap="truncate">
          entries {status.recentEntries.slice(-3).reverse().map((e) => `${labelOf(e.asset)} ${e.side} ${e.score}/5 ${state?.orders.some((o) => o.orderId === e.orderId) ? "working" : "done"}`).join(" · ")}
        </Text>
      ) : null}
      <Title text="THESIS" focused={false} />
      {thesis.slice(0, room).map((l, i) => <Text key={i} wrap="truncate">{l || " "}</Text>)}
      {thesis.length > room && <Text dimColor>  … {thesis.length - room} more lines</Text>}
      <Title text="TICKS" focused={false} />
      <Text dimColor>{"  "}{cell("Time", 7)}{cell("Wake", 22)}{cell("Cost", 8, true)}{"  "}Decision</Text>
      {recent.length === 0 ? <Text dimColor>  No ticks yet</Text> : recent.map((t) => (
        <Text key={t.at} wrap="truncate">{"  "}{cell(new Date(t.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }), 7)}{cell(t.wake, 22)}{cell(t.costUsd === undefined ? "-" : `$${t.costUsd.toFixed(3)}`, 8, true)}{"  "}{(t.entries?.length ? `[${t.entries.map((e) => `${e.score}/5`).join(",")}] ` : "")}{(t.decision ?? "").replace(/\s+/g, " ")}</Text>
      ))}
    </Box>
  );
}

function Help() {
  const row = (k: string, d: string): ReactNode => <Text key={k}><Text bold color="cyan">{k.padEnd(10)}</Text>{d}</Text>;
  return (
    <Box flexDirection="column" borderStyle="round" paddingX={2}>
      <Text bold>propr-desk keys</Text>
      {[
        ["j/k ↑↓", "move selection"], ["tab", "switch positions / orders"], ["n", "new bracket (limit entry + stop + TP)"],
        ["c", "close 50% of selected position (market)"], ["C", "close all of selected position (y to confirm)"],
        ["m", "move stop of selected position"], ["v", "set leverage of the selected asset (y to confirm; not with a position open)"], ["x", "cancel selected order (y to confirm)"],
        ["g", "toggle desk / agent view"], ["r", "refresh now (auto every 5s)"], ["?", "this help"], ["q", "quit"],
      ].map(([k, d]) => row(k!, d!))}
      <Text bold>In the agent view</Text>
      {[["p", "pause / resume (y to confirm resume)"], ["d", "dry-run on / off (y to confirm going live)"], ["t", "tick now (not while paused)"], ["v", "agent target leverage"], ["n / s / e", "news interval (min) / stale entry age (h) / max entry distance (%)"], ["b / h", "daily LLM budget ($) / max quiet hours before a forced decision"], ["m / f / w", "cycle decider model / effort / manager model"], ["M", "toggle web / TUI order rules: strict (limit-only, reward:risk, ATR stop) / structural (account guards only)"], ["c / k / x", "soft trigger persistence (wakes) / cooldown (min) / max escalations per hour"], ["i / l / o / u", "min entry offset % / level tolerance % / min stop (4h ATR) / min reward:risk"], ["y / z", "max new entries per day / re-entry cooldown after a stop-out (min)"], ["C / H", "min confidence score / catalyst horizon (h)"], ["G / P", "wake on move / on level approach (x 1h ATR)"], ["A / Q", "scheduled tick (s) while a market is active / all quiet"], ["I", "max idle (min) between LLM ticks: a scheduled tick with nothing changed skips the LLM"], ["S / X / T", "chase: limit through the mid (%) / abandon after a run of (%) / abandon after (min)"], ["E", "toggle new entries while a market is quiet (blocked / allowed)"], ["3 / 4 / 5", "size share (%) of the margin-allowed quantity at confidence 3 / 4 / 5"], ["a", "cycle aggressiveness low / normal / high (the bar for taking trades)"]].map(([k, d]) => row(k!, d!))}
      <Text bold>In the ticket</Text>
      {[["a", "cycle the market"], ["l / s", "long / short"], ["tab ↑↓", "next / previous field"], ["enter", "send"], ["esc", "cancel"]].map(([k, d]) => row(k!, d!))}
      <Text dimColor>a/l/s are hotkeys in number fields and plain letters in the note. Any key closes this help.</Text>
    </Box>
  );
}
