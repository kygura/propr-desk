import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientFromEnv, type DeskClient, type Heartbeat } from "../../client/src/index.js";
import { TEXT_MAX } from "../../backend/src/limits.js";
import { BEAT_MS, createControl, estimateCost, type Control } from "./control.js";
import { journalTo, makeTools } from "./tools.js";
import { fetchDesk, fetchMids, wakeReason, type Level, type Snap } from "./wake.js";

// THESIS.md and journal.md live here: set AGENT_STATE_DIR to a persistent volume on hosts with an ephemeral disk.
const STATE_DIR = process.env.AGENT_STATE_DIR ?? new URL("..", import.meta.url).pathname;
const JOURNAL = join(STATE_DIR, "journal.md");
const THESIS = join(STATE_DIR, "THESIS.md"); // gitignored, rewritten by update_thesis
const PLAYBOOK = new URL("../../PLAYBOOK.md", import.meta.url).pathname;
const CONFIG_FILE = join(STATE_DIR, "agent-config.json"); // last config received from the desk
const ONCE = process.argv.includes("--once");
const ENV_DRY = process.env.DRY_RUN === "1";
const STATE_MS = 120_000; // desk state (positions + working orders) is polled at most this often
const IDLE_MS = 5_000; // while waiting, config changes (pause, tick now) are noticed this fast
const END = new Date("2026-12-07T20:00:00Z"); // ponytail: hardcoded competition end, confirm the exact time on the site
const MODEL = "claude-opus-5-5";
const MAX_ITERATIONS = 25;

let ctl!: Control; // set in main(), so importing this module has no side effects
const journal = journalTo(JOURNAL, () => ctl.dry());
const tail = (n: number) => (existsSync(JOURNAL) ? readFileSync(JOURNAL, "utf8").split("\n").filter(Boolean).slice(-n).join("\n") : "");

const SYSTEM = `You are the autonomous trader for a Propr.xyz paper-trading competition (SP500 and NASDAQ perps on Hyperliquid).
Goal: finish with the highest REALIZED P&L on the leaderboard by the end. No real money is at stake; risk is acceptable,
but do not blow the account: an account at zero cannot win.

Each tick: call get_state, pull candles you need, decide, act with the tools, and finish with write_journal.
The user message gives the wake reason and your living thesis (THESIS.md); the playbook below holds the stable rules.
Prefer doing nothing over forcing a trade; most ticks should be a hold.
Stops: to move a stop use move_stop (it places the new stop, then cancels the old ones).
Never leave a position without a stop. Tool errors from guardrails are hard limits: adjust, do not retry around them.

Leverage: the operator wants high-leverage trades. Target leverage is {target}x, isolated margin. get_state lists the real leverage
per asset (LEV lines); when it differs from the target and the asset has no open position, call set_leverage first (it is
refused while a position is open). Size each trade by stop distance, not by leverage: quantity = the dollars you accept
losing / |entry - stop|, then make sure it fits the margin cap (total initial margin incl. the new order under 80% of balance).
An isolated position is liquidated about half of entry/leverage away from entry, and open_bracket rejects a stop farther than 80% of that distance,
so at high leverage the stop has to be tight. Ranking is by REALIZED P&L until Dec 7: take profit when it is there.

News: you have a web_search tool. Market-moving news means Fed/FOMC speakers, CPI/PCE/NFP/jobs data, megacap earnings,
geopolitics, and today's macro calendar. Search only when relevant.
A "scheduled" tick with no price event: at most one quick search. An event tick (price move, level touched, position change):
search what caused the move before acting.

Thesis: when tape or news invalidates or sharpens your bias or levels, rewrite THESIS.md with update_thesis (full markdown,
keep it under ~60 lines, give the reason). Do not rewrite it for noise.

<playbook>
{playbook}
</playbook>`;

/** THESIS.md is seeded once from the Thesis + Levels sections of the playbook. */
function loadThesis(playbook: string): string {
  if (!existsSync(THESIS)) writeFileSync(THESIS, (playbook.match(/## Thesis[\s\S]*?(?=\n## Live setups)/)?.[0] ?? "## Thesis\n(none yet)") + "\n");
  return readFileSync(THESIS, "utf8");
}

export async function tick(anthropic: Anthropic, desk: DeskClient, wake = "scheduled"): Promise<Partial<Heartbeat>> {
  const now = new Date();
  const playbook = readFileSync(PLAYBOOK, "utf8");
  const recent = tail(40);
  const left = END.getTime() - now.getTime();
  const user =
    `Time now: ${now.toISOString().slice(0, 16).replace("T", " ")} UTC. Competition ends in ${Math.floor(left / 86_400_000)}d ${Math.floor((left % 86_400_000) / 3_600_000)}h.\n` +
    `Wake reason: ${wake}\n\nCurrent thesis (THESIS.md):\n${loadThesis(playbook)}\n\nRecent journal:\n${recent}\nRun this tick.`;

  const runner = anthropic.beta.messages.toolRunner({
    model: MODEL,
    max_tokens: 16000,
    max_iterations: MAX_ITERATIONS,
    output_config: { effort: "high" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: [{ type: "text", text: SYSTEM.replace("{target}", String(ctl.cfg.targetLeverage)).replace("{playbook}", playbook), cache_control: { type: "ephemeral" } }],
    tools: [
      ...makeTools({ client: desk, dry: ctl.dry, paused: () => ctl.paused, journal, thesisFile: THESIS }).map((t) => betaZodTool({ name: t.name, description: t.description, inputSchema: t.inputSchema, run: t.run })),
      { type: "web_search_20260209", name: "web_search", max_uses: 5 }, // server tool: the runner resumes pause_turn itself (sdk >= 0.121)
    ],
    messages: [{ role: "user", content: user }],
  });

  let iterations = 0, input = 0, cacheWrite = 0, cached = 0, output = 0, searches = 0, thesisUpdates = 0;
  let last: Anthropic.Beta.BetaMessage | undefined;
  for await (const message of runner) {
    iterations++;
    input += message.usage.input_tokens;
    cacheWrite += message.usage.cache_creation_input_tokens ?? 0;
    cached += message.usage.cache_read_input_tokens ?? 0;
    output += message.usage.output_tokens;
    for (const b of message.content) {
      if (b.type === "server_tool_use" && b.name === "web_search") searches++;
      if (b.type === "tool_use" && b.name === "update_thesis") thesisUpdates++;
    }
    last = message;
  }
  if (last?.stop_reason === "refusal") journal(`tick refused: ${JSON.stringify(last.stop_details)}`);
  else if (last?.stop_reason === "tool_use" || last?.stop_reason === "pause_turn") journal(`tick stopped at the ${MAX_ITERATIONS}-iteration cap`);
  console.log(`${now.toISOString()} wake="${wake}" stop=${last?.stop_reason} iterations=${iterations} in=${input + cacheWrite} cache_read=${cached} out=${output} searches=${searches} thesis_updates=${thesisUpdates}`);
  const tokens = { in: input, out: output, cacheRead: cached, cacheWrite };
  return {
    at: new Date().toISOString(), // when the tick finished, so a resent report is recognisable
    wake,
    decision: last?.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim().slice(0, TEXT_MAX.decision),
    stopReason: last?.stop_reason ?? null,
    tokens, searches, thesisUpdates,
    thesis: loadThesis(playbook).slice(0, TEXT_MAX.thesis),
    journalTail: tail(40).slice(-TEXT_MAX.journalTail),
    costUsd: Math.round(estimateCost(tokens, searches) * 1e4) / 1e4,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wake baseline, taken after a tick so the agent's own fills do not wake it again. */
async function snapshot(desk: DeskClient): Promise<Snap> {
  for (;;) {
    try {
      const [mids, { positions }] = await Promise.all([fetchMids(), fetchDesk(desk)]);
      return { at: Date.now(), mids, positions };
    } catch (e) {
      console.error("snapshot failed, retrying:", (e as Error).message);
      await sleep(ctl.cfg.pollSeconds * 1000);
    }
  }
}

/** Cheap loop, no LLM: allMids every pollSeconds, desk state every STATE_MS. Resolves with the reason to tick. Paused = idle. */
async function waitForWake(desk: DeskClient, last: Snap): Promise<string> {
  let positions = last.positions, levels: Level[] = [], stateAt = 0, polledAt = Date.now();
  for (;;) {
    await sleep(IDLE_MS);
    if (ctl.manualWake()) return "manual"; // drops a request seen while paused
    if (ctl.paused) continue; // heartbeats keep flowing; on resume the old baseline reports what moved meanwhile
    if (Date.now() - polledAt < ctl.cfg.pollSeconds * 1000) continue;
    polledAt = Date.now();
    try {
      const at = polledAt, mids = await fetchMids();
      if (at - stateAt >= STATE_MS) {
        ({ positions, levels } = await fetchDesk(desk));
        stateAt = at;
      }
      const { tickSeconds: tickSec, movePct, nearPct, minGapSeconds: minGapSec } = ctl.cfg;
      const reason = wakeReason({ tickSec, movePct, nearPct, minGapSec }, last, { at, mids, positions }, levels);
      if (reason) return reason;
    } catch (e) {
      console.error("poll failed:", (e as Error).message); // transient: keep polling, the scheduled tick still comes
    }
  }
}

/** Liveness for hosts that pause idle servers: an external pinger keeps the VM awake. Answers {ok:true} only, no account data. */
function serveHealth() {
  if (!process.env.PORT || ONCE) return;
  Bun.serve({ port: Number(process.env.PORT), hostname: "0.0.0.0", fetch: () => Response.json({ ok: true }) });
  // ponytail: self-ping through the public URL so the host sees traffic; drop if the host gets an always-on option
  const self = process.env.PUBLIC_URL;
  if (self) setInterval(() => fetch(self, { signal: AbortSignal.timeout(10_000) }).catch(() => {}), 25_000);
}

async function main() {
  mkdirSync(STATE_DIR, { recursive: true });
  serveHealth();
  const anthropic = new Anthropic();
  const desk = clientFromEnv(); // one client, so one login for the whole process
  ctl = createControl(desk, ENV_DRY, { stateFile: CONFIG_FILE, offline: ONCE, journal });
  console.log(`config source: ${await ctl.start()}`); // desk down: saved config, else paused
  setInterval(() => void ctl.beat(), BEAT_MS / 3).unref(); // throttled to BEAT_MS; keeps the card live through long ticks
  let wake: string | null = "startup";
  while (Date.now() < END.getTime()) {
    if (wake && !ctl.paused) { // checked right before the tick: a pause that landed while waiting wins
      try {
        await ctl.beat(await tick(anthropic, desk, wake), true);
      } catch (e) {
        // Keep the loop alive; exchange-side SL/TP protect positions meanwhile.
        const msg = `${(e as Error).name}: ${String((e as Error).message).slice(0, 200)}`;
        try { journal(`tick error: ${msg}`); } catch { /* unwritable state dir */ }
        console.error("tick error:", msg);
        await ctl.beat({ at: new Date().toISOString(), wake, stopReason: `error: ${msg}`.slice(0, TEXT_MAX.stopReason) }, true);
      }
    }
    if (ONCE) return;
    wake = await waitForWake(desk, await snapshot(desk));
  }
}

if (import.meta.main) await main();
