import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { clientFromEnv, type DeskClient } from "../../client/src/index.js";
import { journalTo, makeTools } from "./tools.js";
import { fetchDesk, fetchMids, wakeReason, type Level, type Snap, type WakeCfg } from "./wake.js";

const JOURNAL = new URL("../journal.md", import.meta.url).pathname;
const PLAYBOOK = new URL("../../PLAYBOOK.md", import.meta.url).pathname;
const THESIS = new URL("../THESIS.md", import.meta.url).pathname; // gitignored, rewritten by update_thesis
const DRY = process.env.DRY_RUN === "1";
const num = (k: string, d: number) => Number(process.env[k]) || d;
const POLL_MS = num("POLL_SECONDS", 30) * 1000;
const STATE_MS = 120_000; // desk state (positions + working orders) is polled at most this often
const WAKE: WakeCfg = { movePct: num("MOVE_PCT", 0.35), nearPct: num("NEAR_PCT", 0.15), minGapSec: num("MIN_GAP_SECONDS", 180), tickSec: num("TICK_SECONDS", 1800) };
const END = new Date("2026-12-07T20:00:00Z"); // ponytail: hardcoded competition end, confirm the exact time on the site
const MODEL = "claude-opus-5-5";
const MAX_ITERATIONS = 25;

const journal = journalTo(JOURNAL, DRY);

const SYSTEM = `You are the autonomous trader for a Propr.xyz paper-trading competition (SP500 and NASDAQ perps on Hyperliquid).
Goal: finish with the highest REALIZED P&L on the leaderboard by the end. No real money is at stake; risk is acceptable,
but do not blow the account: an account at zero cannot win.

Each tick: call get_state, pull candles you need, decide, act with the tools, and finish with write_journal.
The user message gives the wake reason and your living thesis (THESIS.md); the playbook below holds the stable rules.
Prefer doing nothing over forcing a trade; most ticks should be a hold.
Stops: to move a stop use move_stop (it places the new stop, then cancels the old ones).
Never leave a position without a stop. Tool errors from guardrails are hard limits: adjust, do not retry around them.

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

export async function tick(anthropic: Anthropic, desk: DeskClient, wake = "scheduled"): Promise<void> {
  const now = new Date();
  const playbook = readFileSync(PLAYBOOK, "utf8");
  const recent = readFileSync(JOURNAL, "utf8").split("\n").filter(Boolean).slice(-40).join("\n");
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
    system: [{ type: "text", text: SYSTEM.replace("{playbook}", playbook), cache_control: { type: "ephemeral" } }],
    tools: [
      ...makeTools({ client: desk, dry: DRY, journal, thesisFile: THESIS }).map((t) => betaZodTool({ name: t.name, description: t.description, inputSchema: t.inputSchema, run: t.run })),
      { type: "web_search_20260209", name: "web_search", max_uses: 5 }, // server tool: the runner resumes pause_turn itself (sdk >= 0.121)
    ],
    messages: [{ role: "user", content: user }],
  });

  let iterations = 0, input = 0, cached = 0, output = 0, searches = 0, thesisUpdates = 0;
  let last: Anthropic.Beta.BetaMessage | undefined;
  for await (const message of runner) {
    iterations++;
    input += message.usage.input_tokens + (message.usage.cache_creation_input_tokens ?? 0);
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
  console.log(`${now.toISOString()} wake="${wake}" stop=${last?.stop_reason} iterations=${iterations} in=${input} cache_read=${cached} out=${output} searches=${searches} thesis_updates=${thesisUpdates}`);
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
      await sleep(POLL_MS);
    }
  }
}

/** Cheap loop, no LLM: allMids every POLL_MS, desk state every STATE_MS. Resolves with the reason to tick. */
async function waitForWake(desk: DeskClient, last: Snap): Promise<string> {
  let positions = last.positions, levels: Level[] = [], stateAt = 0;
  for (;;) {
    await sleep(POLL_MS);
    try {
      const at = Date.now(), mids = await fetchMids();
      if (at - stateAt >= STATE_MS) {
        ({ positions, levels } = await fetchDesk(desk));
        stateAt = at;
      }
      const reason = wakeReason(WAKE, last, { at, mids, positions }, levels);
      if (reason) return reason;
    } catch (e) {
      console.error("poll failed:", (e as Error).message); // transient: keep polling, the scheduled tick still comes
    }
  }
}

/** Liveness for hosts that pause idle servers: an external pinger keeps the VM awake. Exposes no account data. */
const health = { startedAt: new Date().toISOString(), lastTickAt: null as string | null, lastWake: null as string | null };
if (process.env.PORT && !process.argv.includes("--once")) {
  Bun.serve({ port: Number(process.env.PORT), hostname: "0.0.0.0", fetch: () => Response.json({ ok: true, ...health }) });
  // ponytail: self-ping through the public URL so the host sees traffic; drop if the host gets an always-on option
  const self = process.env.PUBLIC_URL;
  if (self) setInterval(() => fetch(self).catch(() => {}), 25_000);
}

async function main() {
  const anthropic = new Anthropic();
  const desk = clientFromEnv(); // one client, so one login for the whole process
  let wake = "startup";
  while (Date.now() < END.getTime()) {
    health.lastTickAt = new Date().toISOString();
    health.lastWake = wake;
    try {
      await tick(anthropic, desk, wake);
    } catch (e) {
      // Keep the loop alive; exchange-side SL/TP protect positions meanwhile.
      journal(`tick error: ${(e as Error).name}: ${String((e as Error).message).slice(0, 200)}`);
      console.error("tick error:", (e as Error).message);
    }
    if (process.argv.includes("--once")) return;
    wake = await waitForWake(desk, await snapshot(desk));
  }
}

if (import.meta.main) await main();
