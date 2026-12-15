#!/usr/bin/env node
/**
 * Tiki UserPromptSubmit hook (#306): record every `/tiki:<cmd> [arg]`
 * invocation in `.tiki/journal.ndjson`.
 *
 * Why: every state change a command makes is a bash line in command prose that
 * the model may skip. This hook is NOT prose: Claude Code runs it for every
 * prompt the user submits, so the journal gets a deterministic record of which
 * command was invoked for which work item. The Stop hook
 * (reconcile-state.mjs --detect-drops -> detect-drops.mjs) compares these
 * records with the `state.mjs step` calls that followed and writes a finding to
 * `.tiki/insights/findings.ndjson` for every invocation whose step call never
 * happened.
 *
 * Record shape (one journal line):
 *   { ts, event: "invoked", command, args?, workId?, sessionId? }
 * There is deliberately NO `step` field, and readJournalEntries() hides
 * `invoked` lines from the step-floor / bootstrap readers, so an invocation can
 * never raise a journal floor or resurrect an entry on its own.
 *
 * Contract: reads the hook payload (JSON) on stdin, prints NOTHING on stdout
 * (UserPromptSubmit stdout is injected into the model's context) and always
 * exits 0. A broken hook must never block the user's prompt.
 *
 * Node built-ins only.
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { resolveTikiPath, JOURNAL_FILE } from "./state.mjs";

// Commands whose first argument is an issue number -> workId issue:N.
const ISSUE_COMMANDS = new Set(["get", "review", "plan", "audit", "execute", "ship", "yolo"]);
// Commands whose first argument is a release version -> workId release:V.
const RELEASE_COMMANDS = new Set(["release"]);

/**
 * Parse a submitted prompt. Returns null when it is not a /tiki:* invocation,
 * else { command, args, workId? }. Accepts `/tiki:audit 42`, `/tiki:audit #42`
 * and `/tiki:release v1.2`. Leading whitespace is ignored; the command must
 * open the prompt (that is how slash commands are submitted).
 */
export function parseTikiInvocation(prompt) {
  if (typeof prompt !== "string") return null;
  const m = prompt.match(/^\s*\/tiki:([a-z][a-z0-9-]*)\b[ \t]*([^\r\n]*)/i);
  if (!m) return null;
  const command = m[1].toLowerCase();
  const args = m[2].trim();
  const first = args.split(/\s+/)[0] || "";
  let workId;
  if (ISSUE_COMMANDS.has(command)) {
    const n = first.match(/^#?(\d+)$/);
    if (n) workId = `issue:${Number(n[1])}`;
  } else if (RELEASE_COMMANDS.has(command)) {
    if (/^v?\d[\w.\-]*$/.test(first)) workId = `release:${first}`;
  }
  return { command, ...(args ? { args } : {}), ...(workId ? { workId } : {}) };
}

/**
 * Append the invocation record for `payload` (a UserPromptSubmit hook payload)
 * to `<tikiPath>/journal.ndjson`. Returns the record, or null when the prompt
 * is not a /tiki:* invocation or the append failed. Never throws.
 */
export function recordInvocation(tikiPath, payload) {
  try {
    const inv = parseTikiInvocation(payload && payload.prompt);
    if (!inv) return null;
    const record = {
      ts: new Date().toISOString(),
      event: "invoked",
      ...inv,
      ...(payload && typeof payload.session_id === "string" ? { sessionId: payload.session_id } : {}),
    };
    if (!fs.existsSync(tikiPath)) fs.mkdirSync(tikiPath, { recursive: true });
    fs.appendFileSync(path.join(tikiPath, JOURNAL_FILE), JSON.stringify(record) + "\n", "utf-8");
    return record;
  } catch {
    return null;
  }
}

function readStdin() {
  try {
    if (process.stdin.isTTY) return "";
    return fs.readFileSync(0, "utf-8");
  } catch {
    return "";
  }
}

function main() {
  try {
    const raw = readStdin();
    let payload = {};
    try {
      payload = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      payload = {};
    }
    if (!parseTikiInvocation(payload.prompt)) return;
    // Hooks run in the project dir, but honor the payload's cwd when given so
    // .tiki resolves to the same place the commands write to.
    if (typeof payload.cwd === "string" && payload.cwd && fs.existsSync(payload.cwd)) {
      try {
        process.chdir(payload.cwd);
      } catch {
        /* keep the current dir */
      }
    }
    const args = process.argv.slice(2);
    const ti = args.indexOf("--tiki-path");
    const override = ti >= 0 ? args[ti + 1] : undefined;
    recordInvocation(resolveTikiPathQuiet(override), payload);
  } catch {
    /* never block the prompt */
  }
}

// resolveTikiPath writes a debug line to stderr when it resolves a worktree to
// the main repo; that is harmless for a hook but keep it quiet anyway.
function resolveTikiPathQuiet(override) {
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = () => true;
  try {
    return resolveTikiPath(override);
  } finally {
    process.stderr.write = write;
  }
}

const isCliEntry = (() => {
  try {
    const thisFile = fileURLToPath(import.meta.url);
    const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : null;
    return entryFile !== null && path.resolve(thisFile) === entryFile;
  } catch {
    return false;
  }
})();

if (isCliEntry) {
  main();
  process.exit(0);
}
