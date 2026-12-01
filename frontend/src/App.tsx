import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, Unauthorized, type MutationResult, type Order, type Position, type State } from "./api";

const ASSETS = { SP500: "xyz:SP500", NASDAQ: "xyz:XYZ100" } as const;
type Label = keyof typeof ASSETS;
// Size decimals per asset (from the Propr playbook): SP500 3, XYZ100 4.
const DECIMALS: Record<string, number> = { "xyz:SP500": 3, "xyz:XYZ100": 4 };
const labelOf = (asset: string) => (asset === ASSETS.NASDAQ ? "NASDAQ" : "SP500");

const num = (s: string) => (s.trim() === "" ? NaN : Number(s));
const money = (n: number) => (Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "-");
const pnlClass = (s: string) => (Number(s) > 0 ? "pos" : Number(s) < 0 ? "neg" : "");

export function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");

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

  /** Run a mutating call, show its outcome, then refresh. Returns true on success. */
  const run = async (label: string, path: string, body: unknown): Promise<boolean> => {
    setResult("");
    try {
      const r = await api<MutationResult>(path, body);
      setResult(`${label}: done. routine ${r.notify.routine}, github ${r.notify.github}, notion ${r.notify.notion}`);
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
        <button className="ghost" onClick={async () => { await api("/logout", {}); setAuthed(false); }}>Log out</button>
      </header>

      {error && <p className="neg">Refresh failed: {error}</p>}
      <Ticket mids={state.mids} run={run} />
      {result && <p className={`result ${result.includes("failed") ? "neg" : "pos"}`} role="status">{result}</p>}
      <Positions positions={state.positions} orders={state.orders} run={run} />
      <Orders orders={state.orders} run={run} />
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

type Run = (label: string, path: string, body: unknown) => Promise<boolean>;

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

function Positions({ positions, orders, run }: { positions: Position[]; orders: Order[]; run: Run }) {
  return (
    <section>
      <h2>Positions</h2>
      {positions.length === 0 ? <p className="muted">No open positions.</p> : (
        <div className="scroll">
          <table>
            <thead><tr><th>Asset</th><th>Side</th><th>Qty</th><th>Entry</th><th>Liq</th><th>uPnL</th><th>Actions</th></tr></thead>
            <tbody>{positions.map((p) => <PositionRow key={p.positionId} p={p} orders={orders} run={run} />)}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function PositionRow({ p, orders, run }: { p: Position; orders: Order[]; run: Run }) {
  const [stop, setStop] = useState("");
  const [busy, setBusy] = useState(false);
  const base = { positionId: p.positionId, asset: p.asset, positionSide: p.positionSide };
  const wrap = async (fn: () => Promise<unknown>) => { setBusy(true); await fn(); setBusy(false); };

  const close = (fraction: number) => wrap(() => {
    const d = 10 ** DECIMALS[p.asset]!;
    const quantity = fraction === 1 ? Number(p.quantity) : Math.floor(Number(p.quantity) * fraction * d) / d;
    return run(`Close ${fraction * 100}% ${labelOf(p.asset)}`, "/reduce", { ...base, quantity, type: "market" });
  });

  // Place the new stop first so the position is never unprotected, then cancel the old stop(s).
  const moveStop = () => wrap(async () => {
    const trigger = num(stop);
    if (!(trigger > 0)) return;
    const old = orders.filter((o) => o.type === "stop_market" && o.asset === p.asset && o.positionSide === p.positionSide);
    const ok = await run("Move stop", "/reduce", { ...base, quantity: Number(p.quantity), type: "stop_market", triggerPrice: trigger, note: "move stop" });
    if (!ok) return;
    setStop("");
    for (const o of old) await run("Cancel old stop", "/cancel", { orderId: o.orderId, note: "replaced by new stop" });
  });

  return (
    <tr>
      <td>{labelOf(p.asset)}</td>
      <td className={p.positionSide}>{p.positionSide}</td>
      <td>{p.quantity}</td>
      <td>{p.entryPrice}</td>
      <td>{p.liquidationPrice ?? "-"}</td>
      <td className={pnlClass(p.unrealizedPnl)}>{money(Number(p.unrealizedPnl))}</td>
      <td className="actions">
        <button disabled={busy} onClick={() => close(0.5)}>Close 50%</button>
        <button disabled={busy} onClick={() => close(1)}>Close all</button>
        <form onSubmit={(e) => { e.preventDefault(); moveStop(); }}>
          <input inputMode="decimal" placeholder="new stop" value={stop} onChange={(e) => setStop(e.target.value)} aria-label="New stop price" />
          <button disabled={busy || !(num(stop) > 0)}>Move stop</button>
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
