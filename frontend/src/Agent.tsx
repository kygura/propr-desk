import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { AgentConfig, AgentTick, AgentView } from "../../backend/src/schema";
import { AGGRESSIVENESS, CONFIG_BOUNDS, DECIDER_EFFORTS, DECIDER_MODELS } from "../../backend/src/limits";
import { api, Unauthorized, type LeverageInfo, type Order } from "./api";
import { labelOf } from "../../backend/src/assets";
import { ago, health, todayCost } from "./agent-lib";
import { BLACKOUT_AFTER_MIN, BLACKOUT_BEFORE_MIN, POST_MIN, PRE_MIN } from "../../agent/src/events";
import { Badge, Button, DataTable, EmptyBlock, ErrorBlock, NoteBlock, Panel, Stat, StatusDot, type Column } from "./ui/components";

const KEYS = Object.keys(CONFIG_BOUNDS) as (keyof typeof CONFIG_BOUNDS)[];
const LABELS: Record<(typeof KEYS)[number], string> = {
  tickSeconds: "Tick every (s, fallback)", movePct: "Wake on move (%, no-ATR fallback)", nearPct: "Wake near level (%)",
  moveAtr: "Wake on move (x 1h ATR)", approachAtr: "Wake on level approach (x 1h ATR)", activeTickSeconds: "Tick every, active regime (s)", quietTickSeconds: "Tick every, quiet regime (s)", maxIdleMin: "Max idle between LLM ticks (min)", chaseMaxSlipPct: "Chase: limit through the mid (%)", chaseMaxPct: "Chase: abandon after a run of (%)", chaseMaxMin: "Chase: abandon after (min)", minGapSeconds: "Min gap (s)", pollSeconds: "Poll every (s)", targetLeverage: "Target leverage (x, unused: the agent picks per trade)",
  newsEveryMinutes: "News search every (min)", staleSetupHours: "Stale entry after (h)", maxEntryDistancePct: "Max entry distance (%)",
  dailyBudgetUsd: "Daily LLM budget ($)", maxQuietHours: "Max quiet hours",
  minEntryOffsetPct: "Min entry offset from mid (%)", levelTolerancePct: "Level tolerance (%)", minStopAtr: "Min stop (x 4h ATR)", minRR: "Min reward:risk",
  minConfidence: "Min confidence score (0-5)", catalystHorizonH: "Catalyst horizon (h)",
  maxNewEntriesPerDay: "Max new entries per day", reentryCooldownMin: "Re-entry cooldown after stop-out (min)",
  volExpansionAtr: "Volatility wake: 1h range (x ATR14)", volCooldownMin: "Volatility wake cooldown per asset (min)",
  softPersist: "Soft trigger persists (wakes)", softCooldownMin: "Soft trigger cooldown (min)", maxEscalationsPerHour: "Max escalations per hour",
};
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { hour12: false, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function AgentTab({ onUnauthorized, levs, orders }: { onUnauthorized: () => void; levs: LeverageInfo[]; orders: Order[] }) {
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

  if (!view) return <Panel><EmptyBlock label={error || "Loading…"} /></Panel>;
  const { config, status, ticks, stale } = view;
  const h = health(view);
  const cost = todayCost(ticks);
  const last = status?.lastTick;
  const dot = { live: "ok", degraded: "degraded", stale: "down", never: "unknown" } as const;
  const tone = { live: "green", degraded: "amber", stale: "red", never: "gray" } as const;

  const cols: Column<AgentTick>[] = [
    { key: "time", label: "Time", render: (t) => when(t.at) },
    { key: "wake", label: "Wake", render: (t) => t.wake },
    { key: "decision", label: "Decision", className: "!whitespace-normal min-w-[16rem] py-2", render: (t) => <span title={t.decision}>{(t.decision ?? "-").slice(0, 140)}</span> },
    { key: "entries", label: "Entries", render: (t) => (t.entries?.length ? t.entries.map((e) => `${labelOf(e.asset)} ${e.side} ${e.score}/5`).join(", ") : "-") },
    { key: "tokens", label: "Tokens in/out/cache", align: "right", render: (t) => (t.tokens ? `${t.tokens.in}/${t.tokens.out}/${t.tokens.cacheRead}` : "-") },
    { key: "cost", label: "Cost", align: "right", render: (t) => (t.costUsd === undefined ? "-" : `$${t.costUsd.toFixed(3)}`) },
  ];

  return (
    <>
      <Panel title="Agent" aside={<Badge tone={tone[h.state]}><StatusDot status={dot[h.state]} />{h.state === "never" ? "never seen" : h.state}</Badge>}>
        <div className="p-[var(--panel-pad)] flex flex-col gap-4">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <Stat label="Host">{status ? <>{status.host} <span className="text-text-secondary">v{status.version}</span></> : "-"}</Stat>
            <Stat label="Heartbeat">{status ? `${ago(status.receivedAt)} ago` : "-"}</Stat>
            <Stat label="Last tick">{last ? `${ago(last.at)} ago (${last.wake})` : "-"}</Stat>
            <Stat label="LLM spend today">
              {status?.budget ? (
                <>${status.budget.spentUsd.toFixed(2)} / ${status.budget.capUsd} <span className="text-text-secondary">{status.budget.screens} screens, {status.budget.escalations} decisions</span>
                  {status.budget.mode !== "ok" && <> <Badge tone={status.budget.mode === "exhausted" ? "red" : "amber"}>budget: {status.budget.mode}</Badge></>}</>
              ) : "-"}
            </Stat>
            <Stat label="Mode">
              <span className="flex flex-wrap gap-1.5">
                {config.paused ? <Badge tone="amber">paused</Badge> : <Badge tone="green">running</Badge>}
                {config.dryRun && <Badge tone="gray">dry-run</Badge>}
              </span>
            </Stat>
            <Stat label="Regime">{status?.regime ?? "-"}</Stat>
          </div>
          {status?.conflict && !stale && (
            <ErrorBlock message={`Two agents are running (${status.conflict.hosts.join(" and ")}, since ${when(status.conflict.since)}). Both pause themselves. Stop one, then restart the other.`} />
          )}
          {stale && <ErrorBlock message="No heartbeat for over 5 minutes: the agent may be down. Exchange-side stops still protect open positions." />}
          {h.state === "degraded" && <NoteBlock tone="amber">Degraded: {h.why}.</NoteBlock>}
          {view.errors && <p className="text-sm text-text-secondary">Some stored data could not be read: {view.errors.join(", ")}.</p>}
          {error && <ErrorBlock message={`Refresh failed: ${error}`} />}
          <div className="flex flex-wrap gap-2">
            <Button tier="ghost" onClick={() => (!config.paused || confirm("Resume the agent? It may trade on its next tick.")) && patch(config.paused ? "Resume" : "Pause", { paused: !config.paused })}>
              {config.paused ? "Resume" : "Pause"}
            </Button>
            <Button tier="ghost" onClick={() => (config.dryRun ? confirm("Turn dry-run off? The agent will place real orders.") : true) && patch(config.dryRun ? "Go live" : "Dry-run on", { dryRun: !config.dryRun })}>
              {config.dryRun ? "Dry-run: on (go live)" : "Dry-run: off (go dry)"}
            </Button>
            <Button tier="ghost" disabled={config.paused} title={config.paused ? "Resume first" : ""} onClick={() => send("Tick now", "/agent/tick-now", {})}>Tick now</Button>
          </div>
          {msg && (msg.includes("failed") ? <ErrorBlock message={msg} /> : <NoteBlock tone="green" role="status">{msg}</NoteBlock>)}
        </div>
      </Panel>

      <Panel title="Recent entries (confidence score)">
        {status?.recentEntries?.length ? (
          <div className="p-[var(--panel-pad)] flex flex-col gap-1">
            {[...status.recentEntries].reverse().map((e) => (
              <span key={e.orderId} className="text-sm tabular">
                {when(e.at)} <b className="font-medium">{labelOf(e.asset)} {e.side}</b> <Badge tone={e.score >= 5 ? "green" : e.score >= 4 ? "green" : e.score >= 3 ? "amber" : "red"}>{e.score}/5</Badge> qty {e.qty}{e.leverage ? ` @${e.leverage}x` : ""}{" "}
                <span className="text-text-secondary">{e.factors || "no factor"} · {orders.some((o) => o.orderId === e.orderId) ? "working" : "filled, cancelled or closed"}</span>
              </span>
            ))}
          </div>
        ) : <EmptyBlock label="No entries placed yet." />}
      </Panel>

      <Panel title="Upcoming events and session windows">
        {status?.events?.length || status?.sessions?.length ? (
          <div className="p-[var(--panel-pad)] grid gap-4 md:grid-cols-2">
            {([[`Events (entries blocked T-${BLACKOUT_BEFORE_MIN} to T+${BLACKOUT_AFTER_MIN})`, status?.events], [`Session windows (wakes at T-${PRE_MIN} and T+${POST_MIN})`, status?.sessions]] as const).map(([title, rows]) => (
              <div key={title} className="flex flex-col gap-1">
                <span className="label">{title}</span>
                {rows?.length ? rows.map((r, i) => <span key={`${i}|${r.at}|${r.name}`} className="text-sm tabular">{r.at.slice(5, 10)} {r.at.slice(11)} <b className="font-medium">{r.name}</b> <span className="text-text-secondary">{r.markets}</span></span>) : <span className="text-sm text-text-secondary">none known</span>}
              </div>
            ))}
          </div>
        ) : <EmptyBlock label="Nothing scheduled is known yet." />}
      </Panel>

      <Panel title="Settings">
        <Thresholds config={config} levs={levs} save={(b) => patch("Settings", b)} />
      </Panel>

      <div className="grid gap-[var(--gutter)] lg:grid-cols-2 items-start">
        <Panel title="Thesis">
          {status?.thesis ? <pre className="doc">{status.thesis}</pre> : <EmptyBlock label="No thesis reported yet." />}
        </Panel>
        <Panel title="Journal tail">
          {status?.journalTail ? <pre className="doc">{status.journalTail}</pre> : <EmptyBlock label="Nothing reported yet." />}
        </Panel>
      </div>

      <Panel title="Ticks" aside={<span className="text-sm text-text-secondary tabular">Cost today (UTC) <b className="text-text-primary font-medium">${cost.usd.toFixed(2)}{cost.partial ? "+" : ""}</b> over the last {ticks.length} ticks</span>}>
        {ticks.length === 0 ? <EmptyBlock label="No ticks yet." /> : <DataTable columns={cols} rows={ticks} rowKey={(t) => t.at} />}
      </Panel>
    </>
  );
}

function Thresholds({ config, levs, save }: { config: AgentConfig; levs: LeverageInfo[]; save: (b: Partial<AgentConfig>) => Promise<boolean> }) {
  const from = (c: AgentConfig) => Object.fromEntries(KEYS.map((k) => [k, String(c[k])])) as Record<(typeof KEYS)[number], string>;
  const [f, setF] = useState(from(config));
  const picks = (c: AgentConfig) => ({ aggressiveness: c.aggressiveness, deciderModel: c.deciderModel, deciderEffort: c.deciderEffort, managerModel: c.managerModel, manualEntryRules: c.manualEntryRules });
  const [pick, setPick] = useState(picks(config));
  const [size, setSize] = useState(config.confidenceSize); // % of the margin-allowed size at confidence 3, 4, 5
  const [quietEntries, setQuietEntries] = useState(config.quietEntries);
  const [dirty, setDirty] = useState(false);
  useEffect(() => { if (!dirty) { setF(from(config)); setPick(picks(config)); setSize(config.confidenceSize); setQuietEntries(config.quietEntries); } }, [config, dirty]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await save({ ...Object.fromEntries(KEYS.map((k) => [k, Number(f[k])])), ...pick, quietEntries, confidenceSize: { 3: Number(size[3]), 4: Number(size[4]), 5: Number(size[5]) } })) setDirty(false);
  };
  return (
    <form onSubmit={submit} className="p-[var(--panel-pad)] flex flex-col gap-4">
      <div className="field-grid">
        {([["aggressiveness", "Aggressiveness (bar for trades)", AGGRESSIVENESS], ["deciderModel", "Decider model (hard triggers)", DECIDER_MODELS], ["managerModel", "Manager model (soft triggers)", DECIDER_MODELS], ["manualEntryRules", "Web / TUI order rules (agent is always strict)", ["strict", "structural"] as const], ["deciderEffort", "Decider effort", DECIDER_EFFORTS]] as const).map(([k, name, opts]) => (
          <label key={k} className="field"><span className="label">{name}</span>
            <select value={pick[k]} onChange={(e) => { setDirty(true); setPick({ ...pick, [k]: e.target.value }); }}>
              {opts.map((o) => <option key={o} value={o}>{o}</option>)}
            </select>
          </label>
        ))}
        {KEYS.map((k) => (
          <label key={k} className="field"><span className="label">{LABELS[k]}</span>
            <input type="number" inputMode="decimal" step="any" min={CONFIG_BOUNDS[k].min} max={CONFIG_BOUNDS[k].max} value={f[k]}
              onChange={(e) => { setDirty(true); setF({ ...f, [k]: e.target.value }); }} />
          </label>
        ))}
        <label className="field"><span className="label">New entries while a market is quiet</span>
          <select value={String(quietEntries)} onChange={(e) => { setDirty(true); setQuietEntries(e.target.value === "true"); }}>
            <option value="false">blocked</option><option value="true">allowed</option>
          </select>
        </label>
        {([3, 4, 5] as const).map((n) => (
          <label key={n} className="field"><span className="label">Size at confidence {n} (% of margin-allowed)</span>
            <input type="number" inputMode="decimal" step="any" min={1} max={100} value={size[n]} onChange={(e) => { setDirty(true); setSize({ ...size, [n]: e.target.value as unknown as number }); }} />
          </label>
        ))}
      </div>
      {(() => {
        const limits = levs.flatMap((l) => (l.proprLimit == null ? [] : [l.proprLimit]));
        const min = limits.length ? Math.min(...limits) : null;
        return min !== null && Number(f.targetLeverage) > min && <p className="text-sm text-text-secondary">Target leverage is above Propr's advisory limit ({min}x). The account may still run it.</p>;
      })()}
      <div className="flex flex-wrap items-center gap-3">
        <Button tier="neutral" disabled={!dirty}>Save settings</Button>
        <span className="text-sm text-text-secondary">Applies within ~30s of the next heartbeat.</span>
      </div>
    </form>
  );
}
