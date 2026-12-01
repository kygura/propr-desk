import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { AgentConfig, AgentView } from "../../backend/src/schema";
import { CONFIG_BOUNDS } from "../../backend/src/limits";
import { api, Unauthorized } from "./api";
import { ago, health, todayCost } from "./agent-lib";

const KEYS = Object.keys(CONFIG_BOUNDS) as (keyof typeof CONFIG_BOUNDS)[];
const LABELS: Record<(typeof KEYS)[number], string> = {
  tickSeconds: "Tick every (s)", movePct: "Wake on move (%)", nearPct: "Wake near level (%)", minGapSeconds: "Min gap (s)", pollSeconds: "Poll every (s)",
};
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { hour12: false, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function AgentTab({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [view, setView] = useState<AgentView | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    try {
      setView(await api<AgentView>("/agent"));
      setError("");
    } catch (e) {
      if (e instanceof Unauthorized) onUnauthorized();
      else setError((e as Error).message);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), 10_000);
    return () => clearInterval(t);
  }, [load]);

  /** Send a control change; true on success. */
  const send = async (label: string, path: string, body: object, method?: string): Promise<boolean> => {
    setMsg("");
    try {
      await api(path, body, method);
      setMsg(`${label}: done`);
      load();
      return true;
    } catch (e) {
      if (e instanceof Unauthorized) onUnauthorized();
      else setMsg(`${label} failed: ${(e as Error).message}`);
      return false;
    }
  };
  const patch = (label: string, body: Partial<AgentConfig>) => send(label, "/agent/config", body, "PUT");

  if (!view) return <section><p className="muted">{error || "Loading…"}</p></section>;
  const { config, status, ticks, stale } = view;
  const h = health(view);
  const cost = todayCost(ticks);
  const last = status?.lastTick;

  return (
    <>
      <section>
        <h2>Agent</h2>
        <div className="agent-status">
          <span className={`dot ${h.state}`} aria-hidden="true" />
          <b>{h.state === "never" ? "never seen" : h.state}</b>
          {status && <span>host <b>{status.host}</b> v{status.version}</span>}
          <span className="muted">heartbeat {ago(status?.receivedAt)} ago</span>
          <span className="muted">last tick {last ? `${ago(last.at)} ago (${last.wake})` : "-"}</span>
          {config.paused && <span className="badge warn">paused</span>}
          {config.dryRun && <span className="badge">dry-run</span>}
        </div>
        {status?.conflict && !stale && (
          <p className="banner" role="alert">Two agents are running ({status.conflict.hosts.join(" and ")}, since {when(status.conflict.since)}). Both pause themselves. Stop one, then restart the other.</p>
        )}
        {stale && <p className="neg">No heartbeat for over 5 minutes: the agent may be down. Exchange-side stops still protect open positions.</p>}
        {h.state === "degraded" && <p className="warn">Degraded: {h.why}.</p>}
        {view.errors && <p className="muted">Some stored data could not be read: {view.errors.join(", ")}.</p>}
        {error && <p className="neg">Refresh failed: {error}</p>}
        <div className="actions row">
          <button onClick={() => (!config.paused || confirm("Resume the agent? It may trade on its next tick.")) && patch(config.paused ? "Resume" : "Pause", { paused: !config.paused })}>
            {config.paused ? "Resume" : "Pause"}
          </button>
          <button onClick={() => (config.dryRun ? confirm("Turn dry-run off? The agent will place real orders.") : true) && patch(config.dryRun ? "Go live" : "Dry-run on", { dryRun: !config.dryRun })}>
            {config.dryRun ? "Dry-run: on (go live)" : "Dry-run: off (go dry)"}
          </button>
          <button disabled={config.paused} title={config.paused ? "Resume first" : ""} onClick={() => send("Tick now", "/agent/tick-now", {})}>Tick now</button>
        </div>
        {msg && <p className={`result ${msg.includes("failed") ? "neg" : "pos"}`} role="status">{msg}</p>}
      </section>

      <section>
        <h2>Settings</h2>
        <Thresholds config={config} save={(b) => patch("Settings", b)} />
      </section>

      <section>
        <h2>Thesis</h2>
        {status?.thesis ? <pre className="doc">{status.thesis}</pre> : <p className="muted">No thesis reported yet.</p>}
      </section>

      <section>
        <h2>Journal tail</h2>
        {status?.journalTail ? <pre className="doc">{status.journalTail}</pre> : <p className="muted">Nothing reported yet.</p>}
      </section>

      <section>
        <h2>Ticks</h2>
        <p className="muted">Cost today (UTC): <b>${cost.usd.toFixed(2)}{cost.partial ? "+" : ""}</b> over the last {ticks.length} ticks</p>
        {ticks.length === 0 ? <p className="muted">No ticks yet.</p> : (
          <div className="scroll">
            <table>
              <thead><tr><th>Time</th><th>Wake</th><th>Decision</th><th>Tokens in/out/cache</th><th>Cost</th></tr></thead>
              <tbody>
                {ticks.map((t) => (
                  <tr key={t.at}>
                    <td>{when(t.at)}</td>
                    <td>{t.wake}</td>
                    <td className="wrap" title={t.decision}>{(t.decision ?? "-").slice(0, 140)}</td>
                    <td>{t.tokens ? `${t.tokens.in}/${t.tokens.out}/${t.tokens.cacheRead}` : "-"}</td>
                    <td>{t.costUsd === undefined ? "-" : `$${t.costUsd.toFixed(3)}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function Thresholds({ config, save }: { config: AgentConfig; save: (b: Partial<AgentConfig>) => Promise<boolean> }) {
  const from = (c: AgentConfig) => Object.fromEntries(KEYS.map((k) => [k, String(c[k])])) as Record<(typeof KEYS)[number], string>;
  const [f, setF] = useState(from(config));
  const [dirty, setDirty] = useState(false);
  useEffect(() => { if (!dirty) setF(from(config)); }, [config, dirty]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await save(Object.fromEntries(KEYS.map((k) => [k, Number(f[k])])))) setDirty(false);
  };
  return (
    <form onSubmit={submit}>
      <div className="fields">
        {KEYS.map((k) => (
          <label key={k}>{LABELS[k]}
            <input type="number" inputMode="decimal" step="any" min={CONFIG_BOUNDS[k].min} max={CONFIG_BOUNDS[k].max} value={f[k]}
              onChange={(e) => { setDirty(true); setF({ ...f, [k]: e.target.value }); }} />
          </label>
        ))}
      </div>
      <p className="actions row"><button disabled={!dirty}>Save settings</button><span className="muted">Applies within ~30s of the next heartbeat.</span></p>
    </form>
  );
}
