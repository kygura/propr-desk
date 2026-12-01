import { getAccount, getPositions } from "./propr";

export interface OrderEvent {
  action: "bracket" | "reduce" | "cancel";
  summary: string;
  note?: string;
  request: unknown;
  orderIds: string[];
  response: unknown;
}
export type SinkStatus = "ok" | "error" | "skipped";
export interface NotifyResult { routine: SinkStatus; github: SinkStatus; notion: SinkStatus }

const ROUTINE_MAX = 65_536;
const NOTION_TEXT_MAX = 1_900; // Notion caps a rich_text item at 2000 chars
const NOTION_VERSION = "2022-06-28"; // verified against the owner's integration; newest is 2026-03-11
const GITHUB_BODY_MAX = 60_000; // GitHub caps a comment at 65536 chars

async function fireRoutine(event: OrderEvent, ts: string): Promise<SinkStatus> {
  const { ROUTINE_ID, ROUTINE_TOKEN } = process.env;
  if (!ROUTINE_ID || !ROUTINE_TOKEN) return "skipped";
  let snapshot: unknown;
  try {
    const [account, positions] = await Promise.all([getAccount(), getPositions()]);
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

async function appendNotion(event: OrderEvent, ts: string): Promise<SinkStatus> {
  const { NOTION_TOKEN, NOTION_PAGE_ID } = process.env;
  if (!NOTION_TOKEN || !NOTION_PAGE_ID) return "skipped";
  const res = await fetch(`https://api.notion.com/v1/blocks/${encodeURIComponent(NOTION_PAGE_ID)}/children`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${NOTION_TOKEN}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      children: [{
        object: "block",
        type: "bulleted_list_item",
        bulleted_list_item: { rich_text: [{ type: "text", text: { content: `${ts} ${event.summary}`.slice(0, NOTION_TEXT_MAX) } }] },
      }],
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`notion ${res.status}: ${(await res.text()).slice(0, 200)}`);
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
  const [routine, github, notion] = await Promise.all([
    settle("routine", fireRoutine(event, ts)),
    settle("github", commentOnGithub(event, ts)),
    settle("notion", appendNotion(event, ts)),
  ]);
  return { routine, github, notion };
}
