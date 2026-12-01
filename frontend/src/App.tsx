import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ulid } from "../../backend/src/ulid";
import { AgentTab } from "./Agent";
import { api, leverageOk, Unauthorized, type LeverageEntry, type LeverageInfo, type MutationResult, type Order, type Position, type State } from "./api";
import { accountEquity } from "../../backend/src/account";
import { ASSET_BY_LABEL, ASSET_LIST, ASSETS, labelOf, type AssetId } from "../../backend/src/assets";
import { leverageError, liquidationPrice } from "../../backend/src/limits";
import { groupOrders, isStopLeg, type OrderCard } from "./orders";
import { closeQty, decimalsOf, stopOnWrongSide } from "./qty";
import { Badge, Button, DataTable, EasedNumber, EmptyBlock, ErrorBlock, NoteBlock, Panel, Segmented, Stat, type Column } from "./ui/components";

type Label = string;

const pendingIds = new Map<string, string>();
const num = (s: string) => (s.trim() === "" ? NaN : Number(s));
const money = (n: number) => (Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "-");
const pnlClass = (s: string) => (Number(s) > 0 ? "text-green-text" : Number(s) < 0 ? "text-red-text" : "");
const usd = (n: number) => (Number.isFinite(n) ? `$${money(n)}` : "-");
const signed = (n: number) => (Number.isFinite(n) ? `${n < 0 ? "\u2212" : "+"}${usd(Math.abs(n))}` : "-");
const level = (s: string | undefined) => (s === undefined ? "-" : Number(s).toLocaleString("en-US", { maximumFractionDigits: 6 }));

export function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [state, setState] = useState<State | null>(null);
  const [levs, setLevs] = useState<LeverageInfo[]>([]);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const [tab, setTab] = useState<"trade" | "agent">("trade");
  const unauthorized = useCallback(() => setAuthed(false), []);

  const refresh = useCallback(async () => {
    try {
      const [s, l] = await Promise.all([api<State>("/state"), api<LeverageEntry[]>("/leverage").then((r) => r.filter(leverageOk)).catch(() => null)]);
      setState(s);
      if (l) setLevs(l);
      setAuthed(true);
      setError("");
    } catch (e) {
      if (e instanceof Unauthorized) setAuthed(false);
      else setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(() => document.visibilityState === "visible" && refresh(), 10_000);
    return () => clearInterval(t);
  }, [refresh]);

  /**
   * Run a mutating call, show its outcome, then refresh. Returns true on success.
   * The same request (path + body) keeps its clientId until it succeeds, so a retry after a
   * timeout is idempotent upstream; changing any field yields a new id.
   */
  const run = async (label: string, path: string, body: object, method?: string): Promise<boolean> => {
    setResult("");
    const key = path + JSON.stringify(body);
    const clientId = pendingIds.get(key) ?? ulid();
    pendingIds.set(key, clientId);
    try {
      const r = await api<MutationResult>(path, { ...body, clientId }, method);
      pendingIds.delete(key);
      const warn = r.warning ?? (r.failed?.length ? `${r.failed.length} cancel(s) failed` : "");
      setResult(`${label}: done${r.cancelled?.length ? `, cancelled ${r.cancelled.length} order(s)` : ""}. Notifications queued.${warn ? ` Warning: ${warn}` : ""}`);
      refresh();
      return true;
    } catch (e) {
      if (e instanceof Unauthorized) setAuthed(false);
      else setResult(`${label} failed: ${(e as Error).message}`);
      return false;
    }
  };

  if (authed === null) return <Centered><p className="text-text-secondary">Loading…</p></Centered>;
  if (!authed) return <Login onDone={refresh} />;
  if (!state) return <Centered><p className="text-text-secondary">Loading…</p>{error && <ErrorBlock message={error} />}</Centered>;

  const a = state.account;
  const bal = accountEquity(a); // equity: the wallet balance shrinks by the margin of every open position
  const upnl = Number(a.totalUnrealizedPnl);
  const TABS = [{ id: "trade", label: "Trade", glyph: "\u224b" }, { id: "agent", label: "Agent", glyph: "\u25c9" }] as const;
  return (
    <div className="min-h-dvh flex flex-col">
      <header className="app-topbar sticky top-0 z-40 h-[var(--topbar-h)] flex items-center justify-between gap-2 px-3 border-b border-border bg-topbar">
        <div className="app-wordmark flex items-center gap-1.5 text-sm uppercase font-semibold tracking-wider font-display">
          propr-desk
          <span className="app-wordmark-dot inline-block w-1.5 h-1.5 bg-accent" />
        </div>
        <nav aria-label="Sections" className="app-nav hidden md:flex items-center gap-3">
          {TABS.map((t) => (
            <button key={t.id} type="button" aria-current={tab === t.id ? "page" : undefined} onClick={() => setTab(t.id)}
              className={`app-nav-link text-xs font-control [text-transform:var(--control-case)] tracking-[var(--control-tracking)] font-[number:var(--control-weight)] pb-1 ${tab === t.id ? "tab-active" : "text-text-secondary hover:text-text-primary"}`}>
              {t.label}
            </button>
          ))}
        </nav>
        <Button tier="ghost" className="whitespace-nowrap" onClick={async () => { await api("/logout", {}); setAuthed(false); }}>Log out</Button>
      </header>

      <main className="flex-1 pb-[calc(56px+env(safe-area-inset-bottom))] md:pb-0">
        <div className="max-w-[1440px] mx-auto px-3 md:px-[var(--gutter)] py-3 flex flex-col gap-[var(--gutter)]">
          <Panel>
            <div className="p-[var(--panel-pad)] grid gap-4 lg:grid-cols-[minmax(0,16rem)_minmax(0,1fr)] lg:items-end">
              <div className="flex flex-col gap-1">
                <span className="label">Unrealized P&amp;L</span>
                <span className={`text-xl font-semibold tabular ${pnlClass(a.totalUnrealizedPnl)}`}>{signed(upnl)}</span>
                <span className="text-sm text-text-secondary tabular">{bal > 0 ? `${upnl < 0 ? "\u2212" : "+"}${(Math.abs(upnl) / bal * 100).toFixed(2)}% of equity` : "-"}</span>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <Stat label="Equity">$<EasedNumber value={bal} format={money} /></Stat>
                <Stat label="Free margin">$<EasedNumber value={Number(a.availableBalance)} format={money} /></Stat>
              </div>
            </div>
            {/* One cell per market: mid, leverage and its editor. Two columns on a phone, five on a wide screen. */}
            <div className="px-[var(--panel-pad)] pb-[var(--panel-pad)] grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4 border-t border-border-subtle pt-3">
              {ASSET_LIST.map((m) => (
                <Stat key={m.id} label={m.label}>
                  <EasedNumber value={state.mids[m.id] ?? NaN} format={money} />
                  <LeverageControl asset={m.id} info={levs.find((l) => l.asset === m.id)} locked={state.positions.some((p) => p.asset === m.id)} run={run} />
                </Stat>
              ))}
            </div>
          </Panel>

          {error && <ErrorBlock message={`Refresh failed: ${error}`} />}
          {tab === "agent" ? <AgentTab onUnauthorized={unauthorized} levs={levs} orders={state.orders} /> : (
            <div className="grid gap-[var(--gutter)] xl:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] items-start">
              <div className="flex flex-col gap-[var(--gutter)]">
                <Ticket mids={state.mids} levs={levs} run={run} />
                {result && (result.includes("failed") ? <ErrorBlock message={result} /> : <NoteBlock tone="green" role="status">{result}</NoteBlock>)}
              </div>
              <div className="flex flex-col gap-[var(--gutter)] min-w-0">
                <Positions positions={state.positions} mids={state.mids} run={run} />
                <Orders orders={state.orders} run={run} />
              </div>
            </div>
          )}
        </div>
      </main>

      <nav aria-label="Sections" className="app-tabbar md:hidden fixed bottom-0 left-0 right-0 z-40 flex bg-topbar border-t border-border h-[calc(56px+env(safe-area-inset-bottom))] pb-[env(safe-area-inset-bottom)]">
        {TABS.map((t) => (
          <button key={t.id} type="button" aria-current={tab === t.id ? "page" : undefined} onClick={() => setTab(t.id)}
            className={`app-tab flex-1 flex flex-col items-center justify-center gap-0.5 border-t-2 ${tab === t.id ? "border-accent text-text-primary" : "border-transparent text-text-secondary"}`}>
            <span aria-hidden="true" className="text-md leading-none">{t.glyph}</span>
            <span className="text-2xs font-control [text-transform:var(--control-case)] tracking-[min(var(--control-tracking),0.02em)] font-[number:var(--control-weight)]">{t.label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}

const Centered = ({ children }: { children: React.ReactNode }) => (
  <div className="min-h-dvh flex flex-col items-center justify-center gap-3 px-4 text-center">{children}</div>
);

/** Small uppercase section label above a block, as in tradespace. */
export const Section = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section className="flex flex-col gap-2" aria-label={title}>
    <h2 className="label">{title}</h2>
    {children}
  </section>
);

function Login({ onDone }: { onDone: () => void }) {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api("/login", { password: pw });
      onDone();
    } catch (x) {
      setErr((x as Error).message);
    }
  };
  return (
    <Centered>
      <form onSubmit={submit} className="panel w-full max-w-[320px]">
        <div className="p-4 flex flex-col gap-3 text-left">
          <h1 className="app-wordmark flex items-center gap-1.5 text-lg uppercase font-semibold tracking-wider font-display">
            propr-desk
            <span className="app-wordmark-dot inline-block w-1.5 h-1.5 bg-accent" />
          </h1>
          <label className="flex flex-col gap-1">
            <span className="label">Password</span>
            <input type="password" autoFocus autoComplete="current-password" aria-invalid={err ? true : undefined} value={pw} onChange={(e) => setPw(e.target.value)} className="w-full" />
          </label>
          {err && <ErrorBlock message={err} />}
          <Button tier="neutral" type="submit" className="w-full h-[var(--control-lg)]">Log in</Button>
        </div>
      </form>
    </Centered>
  );
}

type Run = (label: string, path: string, body: object, method?: string) => Promise<boolean>;

/** Propr's advisory max next to ours, muted; says so when the leverage is above it (the account may still run it). */
function ProprLimit({ info, leverage = info.leverage }: { info: LeverageInfo; leverage?: number }) {
  if (info.proprLimit == null) return null;
  return <span className="text-xs opacity-70">Propr limit {info.proprLimit}x{leverage > info.proprLimit ? ": above it, advisory only" : ""}</span>;
}

/** Leverage of one asset with a small edit form; a position that is open locks it (the server refuses the change too). */
function LeverageControl({ asset, info, locked, run }: { asset: AssetId; info: LeverageInfo | undefined; locked: boolean; run: Run }) {
  const [v, setV] = useState<string | null>(null);
  if (!info) return <span className="block text-sm text-text-secondary">lev -</span>;
  if (v === null) {
    return (
      <span className="flex flex-col text-sm text-text-secondary">
        <span className="flex items-center gap-2">
          {info.leverage}x {info.marginMode}
          <button type="button" className="underline disabled:no-underline disabled:opacity-50" disabled={locked} title={locked ? "Close the position first" : ""} onClick={() => setV(String(info.leverage))}>Edit</button>
        </span>
        <ProprLimit info={info} />
      </span>
    );
  }
  const n = num(v);
  const bad = leverageError(n, asset);
  return (
    <form className="flex items-center gap-1.5 pt-1" onSubmit={async (e) => {
      e.preventDefault();
      if (bad || !confirm(`Set ${labelOf(asset)} leverage to ${n}x isolated?`)) return;
      if (await run(`Leverage ${labelOf(asset)}`, "/leverage", { asset, leverage: n }, "PUT")) setV(null);
    }}>
      <input className="w-14" inputMode="numeric" aria-label={`${labelOf(asset)} leverage`} value={v} onChange={(e) => setV(e.target.value)} autoFocus />
      <Button tier="ghost" disabled={!!bad} title={bad ?? ""}>Set</Button>
      <Button tier="ghost" type="button" onClick={() => setV(null)}>Cancel</Button>
      {n > 0 && <ProprLimit info={info} leverage={n} />}
    </form>
  );
}

function Ticket({ mids, levs, run }: { mids: Record<string, number>; levs: LeverageInfo[]; run: Run }) {
  const [label, setLabel] = useState<Label>("SP500");
  const [side, setSide] = useState<"long" | "short">("long");
  const [f, setF] = useState({ quantity: "", entry: "", stop: "", tp: "", note: "" });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  const asset = ASSET_BY_LABEL[label]!;
  const qty = num(f.quantity), stop = num(f.stop), tp = num(f.tp);
  const ref = f.entry.trim() ? num(f.entry) : (mids[asset] ?? NaN);
  const risk = Math.abs(ref - stop) * qty;
  const reward = Math.abs(tp - ref) * qty;
  // Mirrors the server-side check; the server stays authoritative.
  const sidesOk = side === "long" ? stop < ref && ref < tp : tp < ref && ref < stop;
  const ready = qty > 0 && ref > 0 && stop > 0 && tp > 0 && f.entry.trim() !== ""; // opening orders are limits
  const levInfo = levs.find((l) => l.asset === asset);
  const lev = levInfo?.leverage;
  const liq = lev && ref > 0 ? liquidationPrice(side, ref, lev) : NaN;
  const stopBeyondLiq = ready && sidesOk && Number.isFinite(liq) && (side === "long" ? stop <= liq : stop >= liq);
  const overCap = ready && qty * ref > ASSETS[asset].capNotional;
  const warn = overCap ? `Notional ${usd(qty * ref)} is over the ${label} tournament cap ${usd(ASSETS[asset].capNotional)}.` : stopBeyondLiq ? `Stop is beyond the estimated liquidation price ${money(liq)}: the position would liquidate first.` : ready && !sidesOk ? (side === "long" ? "Long: stop must be below entry, TP above." : "Short: stop must be above entry, TP below.") : "";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || !sidesOk || busy) return;
    setBusy(true);
    const ok = await run("Bracket", "/bracket", {
      asset, side, quantity: qty, stop, takeProfit: tp,
      ...(f.entry.trim() && { entryPrice: num(f.entry) }),
      ...(f.note.trim() && { note: f.note.trim() }),
    });
    if (ok) setF({ quantity: "", entry: "", stop: "", tp: "", note: "" });
    setBusy(false);
  };

  return (
    <Panel title="Order ticket">
      <form onSubmit={submit} className="p-[var(--panel-pad)] flex flex-col gap-4">
        <div className="flex flex-wrap gap-3">
          <Segmented label="Asset" options={ASSET_LIST.map((m) => ({ value: m.label, label: m.label }))} value={label} onChange={setLabel} />
          <Segmented label="Side" options={[{ value: "long", label: "Long", tone: "green" }, { value: "short", label: "Short", tone: "red" }]} value={side} onChange={setSide} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="field"><span className="label">Quantity</span><input inputMode="decimal" value={f.quantity} onChange={set("quantity")} autoFocus /></label>
          <label className="field"><span className="label">Entry (limit, required)</span><input inputMode="decimal" value={f.entry} onChange={set("entry")} placeholder={mids[asset] ? `mid ${mids[asset]}` : ""} /></label>
          <label className="field"><span className="label">Stop</span><input inputMode="decimal" value={f.stop} onChange={set("stop")} /></label>
          <label className="field"><span className="label">Take profit</span><input inputMode="decimal" value={f.tp} onChange={set("tp")} /></label>
          <label className="field col-span-2"><span className="label">Note</span><input value={f.note} onChange={set("note")} maxLength={500} /></label>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 border-t border-border-subtle pt-3">
          <Stat label="Notional">{usd(qty * ref)}</Stat>
          <Stat label="Risk"><span className="text-red-text">{usd(risk)}</span></Stat>
          <Stat label="Reward"><span className="text-green-text">{usd(reward)}</span></Stat>
          <Stat label="R">{risk > 0 ? (reward / risk).toFixed(2) : "-"}</Stat>
          <Stat label="Leverage">{lev ? `${lev}x` : "-"}</Stat>
          <Stat label="Margin">{lev ? usd(qty * ref / lev) : "-"}</Stat>
          <Stat label="Est. liq">{money(liq)}</Stat>
        </div>
        {warn && <p className="text-sm text-red-text">{warn}</p>}
        {levInfo && <ProprLimit info={levInfo} />}
        <Button tier="neutral" type="submit" className={`w-full h-[var(--control-lg)] ${side === "long" ? "enabled:bg-green enabled:hover:bg-green/85" : "enabled:bg-red enabled:hover:bg-red/85"} enabled:text-body`} disabled={!ready || !sidesOk || overCap || busy}>
          {busy ? "Sending…" : `${side === "long" ? "Buy" : "Sell"} ${label} limit + stop + TP`}
        </Button>
      </form>
    </Panel>
  );
}

const sideBadge = (s: string) => <Badge tone={s === "long" ? "green" : "red"}>{s === "long" ? "\u25b2 Long" : "\u25bc Short"}</Badge>;

function Positions({ positions, mids, run }: { positions: Position[]; mids: Record<string, number>; run: Run }) {
  const cols: Column<Position>[] = [
    { key: "asset", label: "Asset", render: (p) => <span className="font-medium">{labelOf(p.asset)}</span> },
    { key: "side", label: "Side", render: (p) => sideBadge(p.positionSide) },
    { key: "qty", label: "Qty", align: "right", render: (p) => p.quantity },
    { key: "entry", label: "Entry", align: "right", render: (p) => p.entryPrice },
    { key: "liq", label: "Liq", align: "right", render: (p) => p.liquidationPrice ?? "-" },
    { key: "pnl", label: "uPnL", align: "right", render: (p) => <span className={pnlClass(p.unrealizedPnl)}>{money(Number(p.unrealizedPnl))}</span> },
    { key: "actions", label: "Actions", className: "!whitespace-normal min-w-[21rem] py-2", render: (p) => <PositionActions p={p} mid={mids[p.asset]} run={run} /> },
  ];
  return (
    <Section title="Open positions">
      <Panel>
        {positions.length === 0 ? <EmptyBlock label="No open positions." /> : (
          <>
            <div className="hidden md:block"><DataTable columns={cols} rows={positions} rowKey={(p) => p.positionId} /></div>
            {/* Phones: a stacked card per position, so the actions never sit off-screen in a scrolling table. */}
            <div className="md:hidden divide-y divide-border-subtle">
              {positions.map((p) => (
                <div key={p.positionId} className="p-[var(--panel-pad)] flex flex-col gap-3">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="text-md font-medium">{labelOf(p.asset)}</h3>
                    {sideBadge(p.positionSide)}
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <Stat label="Qty">{p.quantity}</Stat>
                    <Stat label="Entry">{p.entryPrice}</Stat>
                    <Stat label="Liq">{p.liquidationPrice ?? "-"}</Stat>
                    <Stat label="uPnL"><span className={pnlClass(p.unrealizedPnl)}>{money(Number(p.unrealizedPnl))}</span></Stat>
                  </div>
                  <PositionActions p={p} mid={mids[p.asset]} run={run} />
                </div>
              ))}
            </div>
          </>
        )}
      </Panel>
    </Section>
  );
}

function PositionActions({ p, mid, run }: { p: Position; mid: number | undefined; run: Run }) {
  const [stop, setStop] = useState("");
  const [busy, setBusy] = useState(false);
  const base = { positionId: p.positionId, asset: p.asset, positionSide: p.positionSide };
  const qty = Number(p.quantity);
  const half = closeQty(qty, decimalsOf(p.asset), 0.5);
  const trigger = num(stop);
  const wrongSide = trigger > 0 && stopOnWrongSide(p.positionSide, trigger, mid);
  const wrap = async (fn: () => Promise<unknown>) => { setBusy(true); await fn(); setBusy(false); };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button tier="ghost" disabled={busy || half <= 0} onClick={() => wrap(() => run(`Close 50% ${labelOf(p.asset)}`, "/reduce", { ...base, quantity: half, type: "market" }))}>Close 50%</Button>
      {/* Close all = market reduce, then the server drops this position's leftover reduce-only orders. */}
      <Button tier="danger" disabled={busy} onClick={() => wrap(() => run(`Close ${labelOf(p.asset)}`, "/close", { ...base, quantity: qty }))}>Close all</Button>
      <form className="flex items-center gap-2" onSubmit={(e) => {
        e.preventDefault();
        if (trigger > 0 && !wrongSide) wrap(async () => { if (await run("Move stop", "/move-stop", { ...base, quantity: qty, triggerPrice: trigger })) setStop(""); });
      }}>
        <input className="w-24" inputMode="decimal" placeholder="new stop" value={stop} onChange={(e) => setStop(e.target.value)} aria-label="New stop price" />
        <Button tier="ghost" disabled={busy || !(trigger > 0) || wrongSide} title={wrongSide ? "Stop is on the wrong side of the mid" : ""}>Move stop</Button>
      </form>
    </div>
  );
}

const LEG: Record<string, { name: string; cancel: string; cls: string }> = {
  limit: { name: "Limit", cancel: "limit", cls: "text-text-primary" }, market: { name: "Market", cancel: "market", cls: "text-text-primary" },
  stop_market: { name: "Stop", cancel: "stop", cls: "text-red-text" }, take_profit_market: { name: "TP", cancel: "TP", cls: "text-green-text" },
};

function Orders({ orders, run }: { orders: Order[]; run: Run }) {
  const cards = groupOrders(orders);
  return (
    <Section title="Working orders">
      {cards.length === 0 ? <Panel><EmptyBlock label="No working orders." /></Panel> : (
        <div className="grid gap-[var(--gutter)] md:grid-cols-2">
          {cards.map((c) => <TicketCard key={c.key} card={c} run={run} />)}
        </div>
      )}
    </Section>
  );
}

function TicketCard({ card, run }: { card: OrderCard; run: Run }) {
  const { orders, entry, direction: dir } = card;
  const uniq = (xs: string[]) => [...new Set(xs)].join(" / ");
  // A bracket whose entry already filled (or a position's own stop/TP) has no entry price to show.
  const title = `${labelOf(orders[0]!.asset)}${dir ? ` ${dir}` : ""}${entry?.type === "limit" ? ` at ${level(entry.price)}` : entry ? "" : " protection"}`;
  return (
    <article className="panel p-[var(--panel-pad)] flex flex-col gap-2">
      <div className="flex items-start justify-between gap-3">
        <h3 className="text-md font-medium">{title}</h3>
        {dir && sideBadge(dir)}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm tabular">
        {orders.map((o) => {
          const leg = LEG[o.type] ?? { name: o.type, cancel: o.type, cls: "text-text-primary" };
          return <span key={o.orderId} className={leg.cls}>{leg.name} {level(o.price ?? o.triggerPrice)}</span>;
        })}
      </div>
      <p className="text-sm text-text-secondary tabular">qty {uniq(orders.map((o) => o.quantity))} · {uniq(orders.map((o) => o.status))}</p>
      <div className="flex flex-wrap gap-2 pt-1">
        {orders.map((o) => {
          const label = `Cancel ${LEG[o.type]?.cancel ?? o.type} ${level(o.price ?? o.triggerPrice)}`;
          // A stop may be a live position's only protection, so it asks first.
          const go = () => (!isStopLeg(o) || confirm(`${label}? ${labelOf(o.asset)} may be left without a stop.`)) && run("Cancel", "/cancel", { orderId: o.orderId });
          return <Button key={o.orderId} tier="ghost" onClick={go}>{label}</Button>;
        })}
      </div>
    </article>
  );
}
