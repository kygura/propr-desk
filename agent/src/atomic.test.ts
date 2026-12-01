import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearIssues, readState, stateIssues, writeAtomic } from "./atomic";

let dir: string, quiet: typeof console.error;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "atomic-")); clearIssues(); quiet = console.error; console.error = () => {}; });
afterEach(() => { console.error = quiet; });

test("writeAtomic leaves the whole new content and no temp file behind", () => {
  const f = join(dir, "a.json");
  writeAtomic(f, '{"a":1}');
  writeAtomic(f, '{"a":2}');
  expect(readFileSync(f, "utf8")).toBe('{"a":2}');
  expect(readdirSync(dir)).toEqual(["a.json"]);
});

test("a write that fails (no such directory) throws before touching the old file", () => {
  const f = join(dir, "a.json");
  writeAtomic(f, "old");
  expect(() => writeAtomic(join(dir, "missing", "a.json"), "new")).toThrow();
  expect(readFileSync(f, "utf8")).toBe("old");
});

test("a missing file is empty, not corrupt", () => {
  expect(readState(join(dir, "nope.json"), (r) => r)).toEqual({ value: null, corrupt: false });
  expect(readState(null, (r) => r)).toEqual({ value: null, corrupt: false });
  expect(stateIssues()).toBeUndefined();
});

test("unparsable or rejected content is moved aside, reported loudly and noted as degraded", () => {
  const f = join(dir, "state.json");
  writeFileSync(f, "{not json");
  expect(readState(f, (r) => r, () => 42)).toEqual({ value: null, corrupt: true });
  expect(existsSync(f)).toBe(false);
  expect(readdirSync(dir)).toEqual(["state.json.corrupt-42"]);
  expect(stateIssues()).toBe("state file corrupt: state.json");
  writeFileSync(f, JSON.stringify({ wrong: true }));
  expect(readState(f, (r: any) => (r.right ? r : null)).corrupt).toBe(true);
  writeFileSync(f, JSON.stringify({ right: 1 }));
  expect(readState(f, (r: any) => (r.right ? r : null))).toEqual({ value: { right: 1 }, corrupt: false });
});
