import type { z } from "zod";
import type { AgentConfig, AgentView, bracketSchema, cancelSchema, closeSchema, configPatchSchema, Heartbeat, leverageSchema, moveStopSchema, reduceSchema } from "../../backend/src/schema.js";
import type { Leaderboard } from "../../backend/src/propr.js";
import { ulid } from "../../backend/src/ulid.js";
import type { LeverageEntry, LeverageInfo, MutationResult, State } from "../../frontend/src/api.js";

export { leverageOk } from "../../frontend/src/api.js";
export type { LeverageEntry, LeverageInfo, MutationResult, Order, Position, State } from "../../frontend/src/api.js";

// Request bodies mirror the backend zod schemas; clientId is generated here.
type Body<T extends z.ZodType> = Omit<z.input<T>, "clientId">;
export type BracketArgs = Body<typeof bracketSchema>;
export type ReduceArgs = Body<typeof reduceSchema>;
export type MoveStopArgs = Body<typeof moveStopSchema>;
export type CloseArgs = Body<typeof closeSchema>;
export type CancelArgs = z.input<typeof cancelSchema>; // cancel has no clientId: cancelling twice is harmless
export type LeverageArgs = z.input<typeof leverageSchema>; // PUT is idempotent: no clientId
export type { AgentConfig, AgentView, Heartbeat };
export type { Leaderboard, Standing } from "../../backend/src/propr.js";
export type ConfigPatch = z.input<typeof configPatchSchema>;

export const DEFAULT_URL = "https://propr-desk-xi.vercel.app";
const TIMEOUT_MS = 30_000;

/** A server `{error}` (or bare HTTP status) as an Error; `body` is the parsed JSON when there was one. */
export class ApiError extends Error {
  constructor(message: string, public status: number, public body: any = {}) {
    super(message);
  }
}

export interface ClientOptions {
  baseUrl: string;
  password: string;
}

export function createClient({ baseUrl, password }: ClientOptions) {
  const root = baseUrl.replace(/\/+$/, "");
  let cookie = "";
  let generation = 0; // bumps on every login so concurrent 401s trigger only one re-login
  let loggingIn: Promise<void> | null = null;
  // Same call (path + body) keeps its clientId until it succeeds, so a retry is idempotent upstream.
  const pendingIds = new Map<string, string>();

  async function send(path: string, body?: unknown, method?: string): Promise<Response> {
    return fetch(`${root}/api${path}`, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: {
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...(cookie && { Cookie: cookie }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  async function read<T>(res: Response): Promise<T> {
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(j.error ?? `HTTP ${res.status}`, res.status, j);
    return j as T;
  }

  function login(seen: number): Promise<void> {
    if (seen !== generation) return Promise.resolve(); // someone already refreshed the session
    loggingIn ??= (async () => {
      try {
        const res = await send("/login", { password });
        await read(res);
        const pair = res.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => c.startsWith("__Host-session="));
        if (!pair) throw new ApiError("Login did not return a session cookie", res.status);
        cookie = pair;
        generation++;
      } finally {
        loggingIn = null;
      }
    })();
    return loggingIn;
  }

  /** Log in lazily, and once more if the session is rejected. */
  async function call<T>(path: string, body?: unknown, method?: string): Promise<T> {
    if (!cookie) await login(generation);
    let res = await send(path, body, method);
    if (res.status === 401) {
      await login(generation);
      res = await send(path, body, method);
    }
    return read<T>(res);
  }

  async function mutate(path: string, body: object): Promise<MutationResult> {
    const key = path + JSON.stringify(body);
    const clientId = pendingIds.get(key) ?? ulid();
    pendingIds.set(key, clientId);
    const r = await call<MutationResult>(path, { ...body, clientId });
    pendingIds.delete(key);
    return r;
  }

  return {
    state: () => call<State>("/state"),
    bracket: (a: BracketArgs) => mutate("/bracket", a),
    reduce: (a: ReduceArgs) => mutate("/reduce", a),
    moveStop: (a: MoveStopArgs) => mutate("/move-stop", a),
    close: (a: CloseArgs) => mutate("/close", a),
    cancel: (a: CancelArgs) => call<MutationResult>("/cancel", a),
    leaderboard: () => call<Leaderboard>("/leaderboard"),
    leverage: () => call<LeverageEntry[]>("/leverage"),
    setLeverage: (a: LeverageArgs) => call<MutationResult>("/leverage", a, "PUT"),
    agent: () => call<AgentView>("/agent"),
    agentConfig: (patch: ConfigPatch) => call<{ config: AgentConfig }>("/agent/config", patch, "PUT"),
    agentTickNow: () => call<{ config: AgentConfig }>("/agent/tick-now", {}),
    /** The agent's report; the reply is the live config, and `conflict` when another host is beating too. */
    agentHeartbeat: (b: Heartbeat) => call<{ config: AgentConfig; conflict: boolean }>("/agent/heartbeat", b),
  };
}

export type DeskClient = ReturnType<typeof createClient>;

/** Client from DESK_URL / DESK_PASSWORD (APP_PASSWORD from the repo's .env is the fallback; Bun loads .env itself). */
export function clientFromEnv(): DeskClient {
  const password = process.env.DESK_PASSWORD ?? process.env.APP_PASSWORD;
  if (!password) throw new Error("DESK_PASSWORD (or APP_PASSWORD in .env) is not set");
  return createClient({ baseUrl: process.env.DESK_URL ?? DEFAULT_URL, password });
}
