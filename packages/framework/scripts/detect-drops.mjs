#!/usr/bin/env node
/**
 * Dropped-step detector (#306).
 *
 * The UserPromptSubmit hook (prompt-hook.mjs) journals every `/tiki:<cmd> <N>`
 * invocation as an `invoked` line. At the end of the turn the Stop hook runs
 * `reconcile-state.mjs --detect-drops`, which calls detectDroppedSteps() BEFORE
 * the reconciler repairs anything. For each invocation of this session that has
 * not been checked yet, the detector looks for a step record (any journal line
 * for the same workId whose `step` is one the command must call, written at or
 * after the invocation). An invocation with none becomes a `dropped-step`
 * finding in `.tiki/insights/findings.ndjson`.
 *
 * A step record is any journal line with a `step`: `state.mjs step` writes
 * start/ok/fail/pause/abort/rejected lines, and the legacy `state.mjs journal`
 * writes start lines. A REJECTED step call counts as made (the shim already
 * logged a `step-rejected` finding for it).
 *
 * Turn scoping: a per-session cursor in `.tiki/insights/drop-cursor.json`
 * records the newest invocation already checked, so each invocation is judged
 * once, at the Stop that ends its turn. Invocations from OTHER sessions are left
 * alone (another terminal may still be mid-command). Without a session id every
 * session's unchecked invocations are judged.
 *
 * Never throws; returns the findings it wrote.
 *
 *   node detect-drops.mjs [--tiki-path P] [--session S]   # manual run
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { resolveTikiPath, readJournalEntries, appendFinding, VALID_STEPS } from "./state.mjs";

// Which step call(s) each command must make. One match is enough.
export const EXPECTED_STEPS_BY_COMMAND = {
  get: ["GET"],
  review: ["REVIEW"],
  plan: ["PLAN"],
  audit: ["AUDIT"],
  execute: ["EXECUTE"],
  ship: ["SHIP"],
  yolo: [...VALID_STEPS],
  release: [...VALID_STEPS],
};

const CURSOR_FILE = "drop-cursor.json";
const FIRST_RUN_WINDOW_MS = 24 * 60 * 60 * 1000;
const CURSOR_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const ANY_SESSION = "*";

function cursorPath(tikiPath) {
  return path.join(tikiPath, "insights", CURSOR_FILE);
}

function readCursor(tikiPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(cursorPath(tikiPath), "utf-8"));
    return parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object"
      ? parsed
      : { sessions: {} };
  } catch {
    return { sessions: {} };
  }
}

function writeCursor(tikiPath, cursor, now) {
  try {
    // Forget sessions not seen for a while so the file stays small.
    for (const [k, v] of Object.entries(cursor.sessions)) {
      const t = Date.parse(v);
      if (Number.isNaN(t) || now - t > CURSOR_TTL_MS) delete cursor.sessions[k];
    }
    const dir = path.dirname(cursorPath(tikiPath));
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${cursorPath(tikiPath)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cursor, null, 2) + "\n", "utf-8");
    fs.renameSync(tmp, cursorPath(tikiPath));
  } catch {
    /* a lost cursor only means an invocation may be re-judged */
  }
}

/**
 * Judge unchecked invocations and append `dropped-step` findings.
 * opts.sessionId: only judge this session's invocations (the Stop payload's
 * session_id). opts.now: clock override for tests. opts.dryRun: do not write.
 */
export function detectDroppedSteps(tikiPath, opts = {}) {
  const written = [];
  try {
    const now = typeof opts.now === "number" ? opts.now : Date.now();
    const sessionId = typeof opts.sessionId === "string" && opts.sessionId ? opts.sessionId : null;
    const entries = readJournalEntries(tikiPath, { all: true });
    const cursor = readCursor(tikiPath);
    const cursorKey = sessionId || ANY_SESSION;
    const since = Date.parse(cursor.sessions[cursorKey]);
    const floorMs = Number.isNaN(since) ? now - FIRST_RUN_WINDOW_MS : since;

    let newest = Number.isNaN(since) ? null : since;
    for (const inv of entries) {
      if (!inv || inv.event !== "invoked") continue;
      if (sessionId && inv.sessionId !== sessionId) continue;
      const invMs = Date.parse(inv.ts);
      if (Number.isNaN(invMs) || invMs <= floorMs || invMs > now) continue;
      if (newest === null || invMs > newest) newest = invMs;

      const expected = EXPECTED_STEPS_BY_COMMAND[inv.command];
      if (!expected || typeof inv.workId !== "string") continue;

      const made = entries.some((e) => {
        if (!e || e.event === "invoked" || e.workId !== inv.workId) return false;
        if (!expected.includes(e.step)) return false;
        const t = Date.parse(e.ts);
        return !Number.isNaN(t) && t >= invMs;
      });
      if (made) continue;

      const finding = {
        kind: "dropped-step",
        command: inv.command,
        workId: inv.workId,
        expected,
        invokedAt: inv.ts,
        ...(inv.sessionId ? { sessionId: inv.sessionId } : {}),
        detail: `/tiki:${inv.command}${inv.args ? " " + inv.args : ""} ended its turn without a ` +
          `'state.mjs step ${inv.workId} ${expected.length === 1 ? expected[0] : "<STEP>"}' call`,
      };
      if (!opts.dryRun) {
        const line = appendFinding(tikiPath, finding);
        if (line) written.push(line);
      } else {
        written.push(finding);
      }
    }

    if (!opts.dryRun && newest !== null) {
      cursor.sessions[cursorKey] = new Date(newest).toISOString();
      writeCursor(tikiPath, cursor, now);
    }
  } catch {
    /* never throw from a hook path */
  }
  return written;
}

/** Read a hook payload from stdin (empty object on TTY / bad JSON). */
export function readHookPayload() {
  try {
    if (process.stdin.isTTY) return {};
    const raw = fs.readFileSync(0, "utf-8");
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function main() {
  const argv = process.argv.slice(2);
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const tikiPath = resolveTikiPath(get("--tiki-path"));
  const found = detectDroppedSteps(tikiPath, { sessionId: get("--session") });
  process.stdout.write(JSON.stringify({ findings: found }, null, 2) + "\n");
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
}
