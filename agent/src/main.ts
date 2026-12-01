import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { readFileSync } from "node:fs";
import { clientFromEnv, type DeskClient } from "../../client/src/index.js";
import { journalTo, makeTools } from "./tools.js";

const JOURNAL = new URL("../journal.md", import.meta.url).pathname;
const PLAYBOOK = new URL("../../PLAYBOOK.md", import.meta.url).pathname;
const DRY = process.env.DRY_RUN === "1";
const TICK_MS = (Number(process.env.TICK_SECONDS) || 1800) * 1000;
const END = new Date("2026-12-07T20:00:00Z"); // ponytail: hardcoded competition end, confirm the exact time on the site
const MODEL = "claude-opus-5-5";
const MAX_ITERATIONS = 25;

const journal = journalTo(JOURNAL, DRY);

const SYSTEM = `You are the autonomous trader for a Propr.xyz paper-trading competition (SP500 and NASDAQ perps on Hyperliquid).
Goal: finish with the highest REALIZED P&L on the leaderboard by the end. No real money is at stake; risk is acceptable,
but do not blow the account: an account at zero cannot win.

Each tick: call get_state, pull candles you need, decide, act with the tools, and finish with write_journal.
Follow the playbook below. Prefer doing nothing over forcing a trade; most ticks should be a hold.
Stops: to move a stop use move_stop (it places the new stop, then cancels the old ones).
Never leave a position without a stop. Tool errors from guardrails are hard limits: adjust, do not retry around them.

<playbook>
{playbook}
</playbook>`;

export async function tick(anthropic: Anthropic, desk: DeskClient): Promise<void> {
  const now = new Date();
  const playbook = readFileSync(PLAYBOOK, "utf8");
  const recent = readFileSync(JOURNAL, "utf8").split("\n").filter(Boolean).slice(-40).join("\n");
  const left = END.getTime() - now.getTime();
  const user =
    `Time now: ${now.toISOString().slice(0, 16).replace("T", " ")} UTC. Competition ends in ${Math.floor(left / 86_400_000)}d ${Math.floor((left % 86_400_000) / 3_600_000)}h.\n` +
    `Recent journal:\n${recent}\nRun this tick.`;

  const runner = anthropic.beta.messages.toolRunner({
    model: MODEL,
    max_tokens: 16000,
    max_iterations: MAX_ITERATIONS,
    output_config: { effort: "high" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: [{ type: "text", text: SYSTEM.replace("{playbook}", playbook), cache_control: { type: "ephemeral" } }],
    tools: makeTools({ client: desk, dry: DRY, journal }).map((t) => betaZodTool({ name: t.name, description: t.description, inputSchema: t.inputSchema, run: t.run })),
    messages: [{ role: "user", content: user }],
  });

  let iterations = 0, input = 0, output = 0;
  let last: Anthropic.Beta.BetaMessage | undefined;
  for await (const message of runner) {
    iterations++;
    input += message.usage.input_tokens + (message.usage.cache_read_input_tokens ?? 0) + (message.usage.cache_creation_input_tokens ?? 0);
    output += message.usage.output_tokens;
    last = message;
  }
  if (last?.stop_reason === "refusal") journal(`tick refused: ${JSON.stringify(last.stop_details)}`);
  else if (last?.stop_reason === "tool_use") journal(`tick stopped at the ${MAX_ITERATIONS}-iteration cap`);
  console.log(`${now.toISOString()} stop=${last?.stop_reason} iterations=${iterations} in=${input} out=${output}`);
}

async function main() {
  const anthropic = new Anthropic();
  const desk = clientFromEnv(); // one client, so one login for the whole process
  while (Date.now() < END.getTime()) {
    try {
      await tick(anthropic, desk);
    } catch (e) {
      // Keep the loop alive; exchange-side SL/TP protect positions meanwhile.
      journal(`tick error: ${(e as Error).name}: ${String((e as Error).message).slice(0, 200)}`);
      console.error("tick error:", (e as Error).message);
    }
    if (process.argv.includes("--once")) return;
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

if (import.meta.main) await main();
