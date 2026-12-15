#!/usr/bin/env node
/**
 * Tiki test-lock hook (#314): a Claude Code `PreToolUse` hook on
 * Edit|Write|MultiEdit|NotebookEdit.
 *
 * While an issue is at EXECUTE (status `executing`), the test files its
 * test-first phase wrote are the answer key: `plan.lockedFiles` (set by
 * `plan.mjs red-check`). An implementation phase or auto-heal that edits a
 * locked test to make it pass would grade its own work, so this hook blocks the
 * tool call.
 *
 * Protocol (Claude Code hooks): the tool call arrives as JSON on stdin
 * ({ cwd, tool_name, tool_input: { file_path | notebook_path, ... } }).
 * Exit 2 with a reason on stderr blocks the call and shows the reason to
 * Claude. Exit 0 allows it. Any internal error allows the call (fail open):
 * a broken hook must never stop every edit in the session.
 *
 * Matching: a locked entry is repo-relative (forward slashes). The edited path
 * matches when it ends with `/<locked entry>`, so the lock also holds inside a
 * release-wave worktree whose root differs from the main repo. Comparison is
 * case-insensitive on Windows.
 *
 * Escape hatch: the user unlocks a file with
 *   node .claude/tiki/scripts/plan.mjs unlock <issue> --file <path> --reason "..."
 * which removes it from lockedFiles and records the unlock on the plan.
 *
 * Bash commands (sed, echo >) are not covered: Claude Code only offers a file
 * path for the file-editing tools.
 *
 * Node built-ins only.
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const LOCKED_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

function norm(p) {
  const s = String(p).replace(/\\/g, "/").replace(/^\.\//, "");
  return process.platform === "win32" ? s.toLowerCase() : s;
}

/** True when `absFile` is the locked repo-relative path `locked`. */
export function matchesLocked(absFile, locked) {
  const file = norm(absFile);
  const rel = norm(locked).replace(/^\/+/, "");
  if (rel === "") return false;
  return file === rel || file.endsWith(`/${rel}`);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return undefined;
  }
}

/**
 * The `.tiki` dir for `cwd`: the main repo's when `cwd` is inside a linked
 * worktree (same rule as state.mjs resolveTikiPath, without its stderr note).
 */
export function tikiPathFor(cwd) {
  let dir = path.resolve(cwd);
  for (;;) {
    const gitEntry = path.join(dir, ".git");
    let stat;
    try {
      stat = fs.statSync(gitEntry);
    } catch {
      stat = undefined;
    }
    if (stat && stat.isDirectory()) return path.join(dir, ".tiki");
    if (stat && stat.isFile()) {
      try {
        const line = fs.readFileSync(gitEntry, "utf-8").split(/\r?\n/, 1)[0] || "";
        const m = /^gitdir:\s*(.+)$/.exec(line);
        const idx = m ? m[1].trim().search(/[\\/]worktrees[\\/]/) : -1;
        if (m && idx !== -1) return path.join(path.dirname(m[1].trim().slice(0, idx)), ".tiki");
      } catch {
        /* fall through */
      }
      return path.join(dir, ".tiki");
    }
    const parent = path.dirname(dir);
    if (parent === dir) return path.join(path.resolve(cwd), ".tiki");
    dir = parent;
  }
}

/**
 * Decide one tool call. Returns null to allow, or { issue, locked } when the
 * target is a locked test of an issue that is executing.
 */
export function lockedTarget(input, { tikiPath } = {}) {
  if (!input || !LOCKED_TOOLS.has(input.tool_name)) return null;
  const ti = input.tool_input || {};
  const target = ti.file_path ?? ti.notebook_path;
  if (typeof target !== "string" || target === "") return null;
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const abs = path.resolve(cwd, target);
  const tiki = tikiPath ?? tikiPathFor(cwd);
  const state = readJson(path.join(tiki, "state.json"));
  const active = state && typeof state.activeWork === "object" && state.activeWork ? state.activeWork : {};
  for (const [key, entry] of Object.entries(active)) {
    if (!key.startsWith("issue:") || !entry) continue;
    if (entry.pipelineStep !== "EXECUTE" || entry.status !== "executing") continue;
    const issue = Number(key.slice("issue:".length));
    const plan = readJson(path.join(tiki, "plans", `issue-${issue}.json`));
    const lockedFiles = Array.isArray(plan?.lockedFiles) ? plan.lockedFiles : [];
    const hit = lockedFiles.find((f) => typeof f === "string" && matchesLocked(abs, f));
    if (hit) return { issue, locked: hit };
  }
  return null;
}

export function blockMessage({ issue, locked }) {
  return (
    `Tiki: ${locked} is a locked test for issue #${issue}. The test-first phase wrote it and ` +
    `plan.mjs red-check proved it failed before the change, so it is the answer key while the ` +
    `issue is at EXECUTE. Do not edit a locked test to make it pass: change the implementation. ` +
    `If the test itself is wrong, stop and ask the user. Only the user may unlock it: ` +
    `node .claude/tiki/scripts/plan.mjs unlock ${issue} --file ${locked} --reason "<why>"`
  );
}

function main() {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, "utf-8"));
  } catch {
    return 0;
  }
  const hit = lockedTarget(input);
  if (!hit) return 0;
  process.stderr.write(blockMessage(hit) + "\n");
  return 2;
}

const isCliEntry = (() => {
  try {
    return process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isCliEntry) {
  let code = 0;
  try {
    code = main();
  } catch {
    code = 0; // fail open
  }
  process.exit(code);
}
