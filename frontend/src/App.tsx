import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ulid } from "../../backend/src/ulid";
import { AgentTab } from "./Agent";
import { api, Unauthorized, type MutationResult, type Order, type Position, type State } from "./api";
import { closeQty, DECIMALS, stopOnWrongSide } from "./qty";

const ASSETS = { SP500: "xyz:SP500", NASDAQ: "xyz:XYZ100" } as const;
type Label = keyof typeof ASSETS;
const labelOf = (asset: string) => (asset === ASSETS.NASDAQ ? "NASDAQ" : "SP500");

const pendingIds = new Map<string, string>();
const num = (s: string) => (s.trim() === "" ? NaN : Number(s));
const money = (n: number) => (Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "-");
const pnlClass = (s: string) => (Number(s) > 0 ? "pos" : Number(s) < 0 ? "neg" : "");

export function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const [tab, setTab] = useState<"trade" | "agent">("trade");
  const unauthorized = useCallback(() => setAuthed(false), []);

  const refresh = useCallback(async () => {
    try {
      setState(await api<State>("/state"));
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
  const run = async (label: string, path: string, body: object): Promise<boolean> => {
    setResult("");
    const key = path + JSON.stringify(body);
    const clientId = pendingIds.get(key) ?? ulid();
    pendingIds.set(key, clientId);
    try {
      const r = await api<MutationResult>(path, { ...body, clientId });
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

  if (authed === null) return <main><p className="muted">Loading…</p></main>;
  if (!authed) return <Login onDone={refresh} />;
  if (!state) return <main><p className="muted">Loading…</p>{error && <p className="neg">{error}</p>}</main>;

  const a = state.account;
  return (
    <main>
      <header>
        <div className="stats">
          <Stat k="Balance" v={money(Number(a.balance))} />
          <Stat k="uPnL" v={money(Number(a.totalUnrealizedPnl))} cls={pnlClass(a.totalUnrealizedPnl)} />
          <Stat k="Available" v={money(Number(a.availableBalance))} />
          <Stat k="SP500" v={money(state.mids["xyz:SP500"] ?? NaN)} />
          <Stat k="NASDAQ" v={money(state.mids["xyz:XYZ100"] ?? NaN)} />
        </div>
        <div className="seg" role="tablist">
          {(["trade", "agent"] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{t === "trade" ? "Trade" : "Agent"}</button>
          ))}
        </div>
        <button className="ghost" onClick={async () => { await api("/logout", {}); setAuthed(false); }}>Log out</button>
      </header>

      {error && <p className="neg">Refresh failed: {error}</p>}
      {tab === "agent" ? <AgentTab onUnauthorized={unauthorized} /> : (
        <>
          <Ticket mids={state.mids} run={run} />
          {result && <p className={`result ${result.includes("failed") ? "neg" : "pos"}`} role="status">{result}</p>}
          <Positions positions={state.positions} mids={state.mids} run={run} />
          <Orders orders={state.orders} run={run} />
        </>
      )}
    </main>
  );
}

const Stat = ({ k, v, cls = "" }: { k: string; v: string; cls?: string }) => (
  <div className="stat"><span className="muted">{k}</span><b className={cls}>{v}</b></div>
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
    <main className="login">
      <form onSubmit={submit}>
        <h1>propr-desk</h1>
        <input type="password" autoFocus autoComplete="current-password" placeholder="Password" value={pw} onChange={(e) => setPw(e.target.value)} />
        <button>Log in</button>
        {err && <p className="neg">{err}</p>}
      </form>
    </main>
  );
}

type Run = (label: string, path: string, body: object) => Promise<boolean>;

function Ticket({ mids, run }: { mids: Record<string, number>; run: Run }) {
  const [label, setLabel] = useState<Label>("SP500");
  const [side, setSide] = useState<"long" | "short">("long");
  const [f, setF] = useState({ quantity: "", entry: "", stop: "", tp: "", note: "" });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  const asset = ASSETS[label];
  const qty = num(f.quantity), stop = num(f.stop), tp = num(f.tp);
  const ref = f.entry.trim() ? num(f.entry) : (mids[asset] ?? NaN);
  const risk = Math.abs(ref - stop) * qty;
  const reward = Math.abs(tp - ref) * qty;
  // Mirrors the server-side check; the server stays authoritative.
  const sidesOk = side === "long" ? stop < ref && ref < tp : tp < ref && ref < stop;
  const ready = qty > 0 && ref > 0 && stop > 0 && tp > 0;
  const warn = ready && !sidesOk ? (side === "long" ? "Long: stop must be below entry, TP above." : "Short: stop must be above entry, TP below.") : "";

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
    <section>
      <h2>Order ticket</h2>
      <form onSubmit={submit} className="ticket">
        <div className="toggles">
          <div className="seg">
            {(Object.keys(ASSETS) as Label[]).map((l) => (
              <button type="button" key={l} className={l === label ? "on" : ""} onClick={() => setLabel(l)}>{l}</button>
            ))}
          </div>
          <div className="seg">
            <button type="button" className={side === "long" ? "on long" : ""} onClick={() => setSide("long")}>Long</button>
            <button type="button" className={side === "short" ? "on short" : ""} onClick={() => setSide("short")}>Short</button>
          </div>
        </div>
        <div className="fields">
          <label>Quantity<input inputMode="decimal" value={f.quantity} onChange={set("quantity")} autoFocus /></label>
          <label>Entry (blank = market)<input inputMode="decimal" value={f.entry} onChange={set("entry")} placeholder={mids[asset] ? `mid ${mids[asset]}` : ""} /></label>
          <label>Stop<input inputMode="decimal" value={f.stop} onChange={set("stop")} /></label>
          <label>Take profit<input inputMode="decimal" value={f.tp} onChange={set("tp")} /></label>
          <label className="wide">Note<input value={f.note} onChange={set("note")} maxLength={500} /></label>
        </div>
        <div className="calc">
          <span>Notional <b>${money(qty * ref)}</b></span>
          <span>Risk <b className="neg">${money(risk)}</b></span>
          <span>Reward <b className="pos">${money(reward)}</b></span>
          <span>R <b>{risk > 0 ? (reward / risk).toFixed(2) : "-"}</b></span>
        </div>
        {warn && <p className="neg">{warn}</p>}
        <button className={`submit ${side}`} disabled={!ready || !sidesOk || busy}>
          {busy ? "Sending…" : `${side === "long" ? "Buy" : "Sell"} ${label} ${f.entry.trim() ? "limit" : "market"} + stop + TP`}
        </button>
      </form>
    </section>
  );
}

function Positions({ positions, mids, run }: { positions: Position[]; mids: Record<string, number>; run: Run }) {
  return (
    <section>
      <h2>Positions</h2>
      {positions.length === 0 ? <p className="muted">No open positions.</p> : (
        <div className="scroll">
          <table>
            <thead><tr><th>Asset</th><th>Side</th><th>Qty</th><th>Entry</th><th>Liq</th><th>uPnL</th><th>Actions</th></tr></thead>
            <tbody>{positions.map((p) => <PositionRow key={p.positionId} p={p} mid={mids[p.asset]} run={run} />)}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function PositionRow({ p, mid, run }: { p: Position; mid: number | undefined; run: Run }) {
  const [stop, setStop] = useState("");
  const [busy, setBusy] = useState(false);
  const base = { positionId: p.positionId, asset: p.asset, positionSide: p.positionSide };
  const qty = Number(p.quantity);
  const half = closeQty(qty, DECIMALS[p.asset]!, 0.5);
  const trigger = num(stop);
  const wrongSide = trigger > 0 && stopOnWrongSide(p.positionSide, trigger, mid);
  const wrap = async (fn: () => Promise<unknown>) => { setBusy(true); await fn(); setBusy(false); };

  return (
    <tr>
      <td>{labelOf(p.asset)}</td>
      <td className={p.positionSide}>{p.positionSide}</td>
      <td>{p.quantity}</td>
      <td>{p.entryPrice}</td>
      <td>{p.liquidationPrice ?? "-"}</td>
      <td className={pnlClass(p.unrealizedPnl)}>{money(Number(p.unrealizedPnl))}</td>
      <td className="actions">
        <button disabled={busy || half <= 0} onClick={() => wrap(() => run(`Close 50% ${labelOf(p.asset)}`, "/reduce", { ...base, quantity: half, type: "market" }))}>Close 50%</button>
        {/* Close all = market reduce, then the server drops this position's leftover reduce-only orders. */}
        <button disabled={busy} onClick={() => wrap(() => run(`Close ${labelOf(p.asset)}`, "/close", { ...base, quantity: qty }))}>Close all</button>
        <form onSubmit={(e) => {
          e.preventDefault();
          if (trigger > 0 && !wrongSide) wrap(async () => { if (await run("Move stop", "/move-stop", { ...base, quantity: qty, triggerPrice: trigger })) setStop(""); });
        }}>
          <input inputMode="decimal" placeholder="new stop" value={stop} onChange={(e) => setStop(e.target.value)} aria-label="New stop price" />
          <button disabled={busy || !(trigger > 0) || wrongSide} title={wrongSide ? "Stop is on the wrong side of the mid" : ""}>Move stop</button>
        </form>
      </td>
    </tr>
  );
}

function Orders({ orders, run }: { orders: Order[]; run: Run }) {
  return (
    <section>
      <h2>Working orders</h2>
      {orders.length === 0 ? <p className="muted">No working orders.</p> : (
        <div className="scroll">
          <table>
            <thead><tr><th>Asset</th><th>Type</th><th>Side</th><th>Qty</th><th>Price</th><th>Trigger</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.orderId}>
                  <td>{labelOf(o.asset)}</td>
                  <td>{o.type}</td>
                  <td>{o.side}/{o.positionSide}</td>
                  <td>{o.quantity}</td>
                  <td>{o.price ?? "-"}</td>
                  <td>{o.triggerPrice ?? "-"}</td>
                  <td>{o.status}</td>
                  <td><button onClick={() => run("Cancel", "/cancel", { orderId: o.orderId })}>Cancel</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
