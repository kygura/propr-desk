import { waitUntil } from "@vercel/functions";
import { getAccount, getPositions } from "./propr.js";

export interface OrderEvent {
  action: "bracket" | "reduce" | "cancel" | "move-stop" | "close" | "leverage";
  summary: string;
  note?: string;
  request: unknown;
  orderIds: string[];
  response: unknown;
  details?: unknown;
}
export type SinkStatus = "ok" | "error" | "skipped";
export interface NotifyResult { routine: SinkStatus; github: SinkStatus }

const SNAPSHOT_MS = 5_000;
const ROUTINE_MAX = 65_536;
const GITHUB_BODY_MAX = 60_000; // GitHub caps a comment at 65536 chars

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, rej) => (t = setTimeout(() => rej(new Error("timed out")), ms)));
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

async function fireRoutine(event: OrderEvent, ts: string): Promise<SinkStatus> {
  const { ROUTINE_ID, ROUTINE_TOKEN } = process.env;
  if (!ROUTINE_ID || !ROUTINE_TOKEN) return "skipped";
  let snapshot: unknown;
  try {
    const [account, positions] = await withTimeout(Promise.all([getAccount(), getPositions()]), SNAPSHOT_MS);
    snapshot = { account, positions };
  } catch (e) {
    snapshot = { error: `snapshot failed: ${(e as Error).message}` };
  }
  const text = `${ts} ${event.summary}\n${JSON.stringify({ ts, event, snapshot })}`.slice(0, ROUTINE_MAX);
  const res = await fetch(`https://api.anthropic.com/v1/claude_code/routines/${encodeURIComponent(ROUTINE_ID)}/fire`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ROUTINE_TOKEN}`,
      "anthropic-beta": "experimental-cc-routine-2026-04-01",
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`routine fire ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return "ok";
}

async function commentOnGithub(event: OrderEvent, ts: string): Promise<SinkStatus> {
  const { GITHUB_TOKEN, GITHUB_REPO, GITHUB_ISSUE_NUMBER } = process.env;
  if (!GITHUB_TOKEN || !GITHUB_REPO || !GITHUB_ISSUE_NUMBER) return "skipped";
  if (!/^[\w.-]+\/[\w.-]+$/.test(GITHUB_REPO) || !/^\d+$/.test(GITHUB_ISSUE_NUMBER)) {
    throw new Error("GITHUB_REPO must be owner/repo and GITHUB_ISSUE_NUMBER numeric");
  }
  const body = `**${ts}** ${event.summary}\n\n\`\`\`json\n${JSON.stringify(event, null, 2)}\n\`\`\``.slice(0, GITHUB_BODY_MAX);
  const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/issues/${GITHUB_ISSUE_NUMBER}/comments`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "propr-desk/1.0",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ body }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`github ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return "ok";
}

const settle = (name: string, p: Promise<SinkStatus>): Promise<SinkStatus> =>
  p.catch((e) => {
    console.error(`notify ${name} failed:`, (e as Error).message);
    return "error";
  });

/** Best-effort fan-out to both sinks in parallel. Never throws. */
export async function notify(event: OrderEvent): Promise<NotifyResult> {
  const ts = new Date().toISOString();
  const [routine, github] = await Promise.all([
    settle("routine", fireRoutine(event, ts)),
    settle("github", commentOnGithub(event, ts)),
  ]);
  return { routine, github };
}

/** Start notifying without delaying the HTTP response. waitUntil keeps the Vercel function alive until it settles. */
export function queueNotify(event: OrderEvent): "queued" {
  const p = notify(event).then((r) => console.log("notify", JSON.stringify(r)));
  try {
    waitUntil(p);
  } catch {
    // Not on Vercel: the un-awaited promise still runs to completion.
  }
  return "queued";
}
