import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { basename } from "node:path";

/** Write `data` so a crash leaves either the old file or the new one, never half of it: temp file, fsync, rename. */
export function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

/** Problems with the agent's state files, shown in the heartbeat as `degraded` until the agent restarts. */
const issues = new Set<string>();
export const stateIssues = () => (issues.size ? [...issues].join("; ").slice(0, 200) : undefined);
export const noteIssue = (s: string) => void issues.add(s);
export const resolveIssue = (s: string) => void issues.delete(s);
export const clearIssues = () => issues.clear();

export interface ReadResult<T> { value: T | null; corrupt: boolean }

/**
 * Read a JSON state file. Missing = fine (null). Unreadable, not JSON, or rejected by `parse` (return null for invalid) = corrupt: the file is
 * moved to `<file>.corrupt-<ts>` so it can be looked at, the problem is logged and noted as an issue, and the caller decides what safe means.
 */
export function readState<T>(file: string | null, parse: (raw: unknown) => T | null, now: () => number = Date.now): ReadResult<T> {
  if (!file || !existsSync(file)) return { value: null, corrupt: false };
  try {
    const v = parse(JSON.parse(readFileSync(file, "utf8")));
    if (v !== null) return { value: v, corrupt: false };
  } catch { /* falls through to corrupt */ }
  const moved = `${file}.corrupt-${now()}`;
  try { renameSync(file, moved); } catch { /* keep going: the issue is what matters */ }
  console.error(`STATE FILE CORRUPT: ${file} moved to ${moved}`);
  noteIssue(`state file corrupt: ${basename(file)}`);
  return { value: null, corrupt: true };
}
