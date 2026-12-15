/**
 * Command-file guards for the pipeline state contract.
 *
 * #211 / #272 originally required every pipeline command to keep its
 * `state.mjs transition --to-step <STEP>` pairing and its `state.mjs journal`
 * line. #306 folded both into ONE boundary call, `state.mjs step <work-id>
 * <STEP>`, which journals and transitions together, so a skipped block can no
 * longer lose one but not the other. The guards below assert the same
 * invariants on the new call:
 *
 *   1. every command keeps its `state.mjs step <work-id> <STEP>` pairings
 *      (#211 invariant, now on `step`);
 *   2. no command calls `state.mjs transition` or `state.mjs journal` directly
 *      (#306 SC1);
 *   3. every <error> branch records failure or pause with a literal
 *      `step ... --outcome fail|pause` call, unless it is marked
 *      state="none" (nothing to record), and every prose instruction to set a
 *      failed/paused status sits next to such a call (#305 SC1);
 *   4. the named failure branches (EXECUTE fail/pause, SHIP pause/fail) exist;
 *   5. every fenced shim block that mutates state is followed by a stop rule
 *      (#305 fix 3).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMMANDS_DIR = path.resolve(__dirname, "..", "commands");

const read = (file) => fs.readFileSync(path.join(COMMANDS_DIR, file), "utf-8").replace(/\r\n/g, "\n");
const allCommandFiles = () => fs.readdirSync(COMMANDS_DIR).filter((f) => f.endsWith(".md")).sort();

// Per-file required step pairings (workId prefix + STEP). Adding a new pipeline
// step or command file is a one-line change here.
const EXPECTED_STEPS = {
  "get.md": { workId: "issue:", steps: ["GET"] },
  "review.md": { workId: "issue:", steps: ["REVIEW"] },
  "plan.md": { workId: "issue:", steps: ["PLAN"] },
  "audit.md": { workId: "issue:", steps: ["AUDIT"] },
  "execute.md": { workId: "issue:", steps: ["EXECUTE", "SHIP"] },
  "ship.md": { workId: "issue:", steps: ["SHIP"] },
  "yolo.md": { workId: "issue:", steps: ["GET", "REVIEW", "PLAN", "AUDIT", "EXECUTE", "SHIP"] },
  "release.md": { workId: "release:", steps: ["EXECUTE", "SHIP"] },
};

// `node ... state.mjs step <issue:|release:>{...} <STEP>` — the STEP must be a
// literal token right after the work id, so a prose mention cannot satisfy it.
const STEP_CALL_RE = /node\s+\S*state\.mjs\s+step\s+(issue:|release:)\S*\s+([A-Z]+)\b/g;

export function extractStepPairs(content) {
  const found = new Set();
  for (const m of content.matchAll(STEP_CALL_RE)) found.add(`${m[1]}${m[2]}`);
  return found;
}

test("every command file keeps its state.mjs step <work-id> <STEP> pairings (#211 invariant, #306)", () => {
  const failures = [];
  for (const [file, { workId, steps }] of Object.entries(EXPECTED_STEPS)) {
    const filePath = path.join(COMMANDS_DIR, file);
    if (!fs.existsSync(filePath)) {
      failures.push(`${file}: file does not exist at ${filePath}`);
      continue;
    }
    const found = extractStepPairs(read(file));
    for (const step of steps) {
      if (!found.has(`${workId}${step}`)) {
        failures.push(
          `${file}: missing 'state.mjs step ${workId}{...} ${step}' call ` +
            `(found: [${[...found].sort().join(", ") || "none"}])`
        );
      }
    }
  }
  assert.equal(
    failures.length,
    0,
    `Pipeline step coverage regressed:\n  - ${failures.join("\n  - ")}\n\n` +
      `Each command file MUST keep its 'state.mjs step <work-id> <STEP>' call so the ` +
      `journal and the desktop kanban reflect pipeline progress (#211, #272, #306).`
  );
});

// #306 SC1: commands call only `step`; the raw pair it replaced is gone.
const RAW_CALL_RE = /node\s+\S*state\.mjs\s+(transition|journal)\b/g;

test("no command file calls state.mjs transition or state.mjs journal directly (#306)", () => {
  const failures = [];
  for (const file of allCommandFiles()) {
    const content = read(file);
    for (const m of content.matchAll(RAW_CALL_RE)) {
      const line = content.slice(0, m.index).split("\n").length;
      failures.push(`${file}:${line}: raw 'state.mjs ${m[1]}' call`);
    }
  }
  assert.equal(
    failures.length,
    0,
    `Raw transition/journal calls found:\n  - ${failures.join("\n  - ")}\n\n` +
      `Use 'node .claude/tiki/scripts/state.mjs step <work-id> <STEP> [--outcome ...]', ` +
      `which journals and transitions in one locked call (#306).`
  );
});

// --- #305 SC1: failure branches record failure/pause -------------------------

const PIPELINE_FILES = Object.keys(EXPECTED_STEPS);
const OUTCOME_FAIL_PAUSE_RE = /state\.mjs\s+step\s+(?:issue:|release:)\S*\s+(?:[A-Z]+|\{STEP\})\s[^\n]*--outcome\s+(fail|pause)\b/;

export function errorBlocks(content) {
  const out = [];
  const re = /<error\b([^>]*)>([\s\S]*?)<\/error>/g;
  for (const m of content.matchAll(re)) {
    const attrs = m[1];
    const type = (attrs.match(/type="([^"]+)"/) || [])[1] || "?";
    const stateNone = /\bstate="none"/.test(attrs);
    out.push({ type, stateNone, body: m[2] });
  }
  return out;
}

test("every <error> branch in pipeline commands records failure/pause via step --outcome fail|pause (#305)", () => {
  const failures = [];
  let checked = 0;
  for (const file of PIPELINE_FILES) {
    for (const { type, stateNone, body } of errorBlocks(read(file))) {
      if (stateNone) continue;
      checked++;
      if (!OUTCOME_FAIL_PAUSE_RE.test(body)) {
        failures.push(`${file} <error type="${type}">: no 'state.mjs step ... --outcome fail|pause' call`);
      }
    }
  }
  assert.ok(checked >= 15, `expected to check at least 15 recording error branches, checked ${checked}`);
  assert.equal(
    failures.length,
    0,
    `Failure branches that do not record state:\n  - ${failures.join("\n  - ")}\n\n` +
      `Add the literal 'node .claude/tiki/scripts/state.mjs step <work-id> <STEP> --outcome fail|pause' ` +
      `line, or mark the error state="none" if there is no work item to record (#305).`
  );
});

// Prose that tells the model to set a failed/paused status must sit within a
// few lines of a literal step call, so "set status to paused" can never again
// be prose only.
const PROSE_STATUS_RE = /(?:status`?\s*(?:to|back to|=|:)\s*`?"?(?:failed|paused)\b)|\bPAUSE the pipeline\b|\bpause the cascade\b|\bMark its issue as failed\b/i;

test("every prose instruction to fail/pause sits next to a literal step --outcome call (#305)", () => {
  const failures = [];
  for (const file of PIPELINE_FILES) {
    const lines = read(file).split("\n");
    lines.forEach((line, i) => {
      if (!PROSE_STATUS_RE.test(line)) return;
      if (/^\s*(?:"status"|status:)/.test(line)) return; // JSON / TS example shapes
      if (/testResults|"passed"/.test(line)) return; // test-result enums, not work status
      const window = lines.slice(Math.max(0, i - 2), i + 12).join("\n");
      if (!OUTCOME_FAIL_PAUSE_RE.test(window)) {
        failures.push(`${file}:${i + 1}: "${line.trim().slice(0, 100)}"`);
      }
    });
  }
  assert.equal(
    failures.length,
    0,
    `Prose-only fail/pause instructions:\n  - ${failures.join("\n  - ")}\n\n` +
      `Follow each with the literal 'state.mjs step ... --outcome fail|pause' line (#305).`
  );
});

test("named failure branches have literal step calls (EXECUTE fail/pause, SHIP pause/fail) (#305)", () => {
  const need = [
    ["execute.md", /step issue:\{number\} EXECUTE --outcome fail\b/],
    ["execute.md", /step issue:\{number\} EXECUTE --outcome pause\b/],
    ["ship.md", /step issue:\{number\} SHIP --outcome pause --reason "pre-ship tests failed"/],
    ["ship.md", /step issue:\{number\} SHIP --outcome pause --reason "pre-ship hook blocked"/],
    ["ship.md", /step issue:\{number\} SHIP --outcome fail\b/],
    // #307: SHIP closes with the one ship-finalize call (it journals SHIP ok).
    ["ship.md", /state\.mjs ship-finalize issue:\{number\}/],
    ["audit.md", /step issue:\{number\} AUDIT --outcome ok\b/],
    // #314: the criteria audit, the red check and the SHIP gate are scripts.
    ["audit.md", /plan\.mjs audit-check \{number\}/],
    ["execute.md", /plan\.mjs red-check \{number\}/],
    ["execute.md", /step issue:\{number\} EXECUTE --outcome pause --reason "red-check failed"/],
    ["execute.md", /plan\.mjs verify-criteria \{number\} --run/],
    ["ship.md", /plan\.mjs ship-check \{number\}/],
    ["ship.md", /step issue:\{number\} SHIP --outcome pause --reason "ship gate: criteria lack passing evidence"/],
    ["release.md", /step release:\{version\} EXECUTE --outcome pause\b/],
  ];
  const failures = need.filter(([f, re]) => !re.test(read(f))).map(([f, re]) => `${f}: ${re.source}`);
  assert.equal(failures.length, 0, `Missing literal failure/pause/ok calls:\n  - ${failures.join("\n  - ")}`);
});

// --- #305 fix 3: a stop rule after every mutating shim call -------------------

// Read-only subcommands need no stop rule.
const READ_ONLY_RE = /state\.mjs\s+(?:get|findings)\b/;
const SHIM_CALL_RE = /node\s+\S*(?:state|plan)\.mjs\s+\S+/;

export function shimBlocksMissingStopRule(content) {
  const lines = content.split("\n");
  const missing = [];
  let inErrors = false;
  for (let i = 0; i < lines.length; i++) {
    if (/<errors>/.test(lines[i])) inErrors = true;
    if (/<\/errors>/.test(lines[i])) inErrors = false;
    const open = lines[i].match(/^(\s*)```/);
    if (!open) continue;
    // Find the closing fence.
    let j = i + 1;
    while (j < lines.length && !/^\s*```\s*$/.test(lines[j])) j++;
    const body = lines.slice(i + 1, j);
    const mutating = body.some((l) => SHIM_CALL_RE.test(l) && !READ_ONLY_RE.test(l));
    // Error branches end the command right after recording the failure.
    if (mutating && !inErrors) {
      const after = lines.slice(j + 1).filter((l) => l.trim() !== "").slice(0, 2).join("\n");
      if (!/Stop rule/.test(after)) missing.push(i + 1);
    }
    i = j;
  }
  return missing;
}

test("every mutating shim code block is followed by a stop rule (#305)", () => {
  const failures = [];
  let blocks = 0;
  for (const file of allCommandFiles()) {
    const content = read(file);
    blocks += (content.match(/node\s+\S*(?:state|plan)\.mjs/g) || []).length;
    for (const line of shimBlocksMissingStopRule(content)) {
      failures.push(`${file}:${line}`);
    }
  }
  assert.ok(blocks > 20, `sanity: expected many shim calls in commands, found ${blocks}`);
  assert.equal(
    failures.length,
    0,
    `Shim code blocks without a stop rule right after them:\n  - ${failures.join("\n  - ")}\n\n` +
      `Add '**Stop rule:** if this exits non-zero ..., STOP. Show the output to the user and do ` +
      `not continue this command.' directly after the closing fence (#305).`
  );
});

test("guard self-check: the stop-rule and error-branch detectors catch a bad fixture", () => {
  const bad = [
    "```bash",
    "node .claude/tiki/scripts/state.mjs step issue:{number} PLAN",
    "```",
    "",
    "Then keep going.",
    "<errors>",
    '  <error type="boom">',
    "    Something broke.",
    "  </error>",
    "</errors>",
  ].join("\n");
  assert.deepEqual(shimBlocksMissingStopRule(bad), [1]);
  const errs = errorBlocks(bad);
  assert.equal(errs.length, 1);
  assert.equal(OUTCOME_FAIL_PAUSE_RE.test(errs[0].body), false);
  assert.deepEqual([...extractStepPairs(bad)], ["issue:PLAN"]);
  assert.equal(RAW_CALL_RE.test("node .claude/tiki/scripts/state.mjs transition issue:1 --to-status x"), true);
});

// Regression assertion for issue #247: yolo.md must NOT reintroduce the
// conditional "the skill will emit it, so the parent won't" dispatch trap. That
// branch (formerly "Pattern A / Pattern B") is exactly how intermediate
// transitions get dropped and the kanban freezes mid-pipeline. The contract is
// now unconditional: always emit the per-step transition from the parent.
test("yolo.md does not reintroduce the conditional-emit (Pattern A/B) trap", () => {
  const filePath = path.join(COMMANDS_DIR, "yolo.md");
  const content = fs.readFileSync(filePath, "utf-8");

  const forbidden = [
    /Pattern A/,
    /Pattern B/,
    /do NOT need to emit/i,
    /you do not have to emit/i,
  ];
  const offenders = forbidden.filter((re) => re.test(content)).map((re) => re.source);

  assert.equal(
    offenders.length,
    0,
    `yolo.md reintroduced conditional transition-emit language [${offenders.join(", ")}]. ` +
    `Transition emission must be UNCONDITIONAL — always emit the per-step shim call from ` +
    `the parent regardless of dispatch (Skill / Agent / Task / inline). Double-emit is a ` +
    `safe no-op; the conditional branch is what drops transitions (issue #247).`
  );

  // And positively assert the unconditional rule is present.
  assert.match(
    content,
    /unconditional|regardless of how you dispatch/i,
    `yolo.md must state the unconditional-emit rule (issue #247).`
  );
});

// Regression assertion for issue #219: the release teardown must append each
// child issue to history.recentIssues (`append-history issue`). Without it, the
// desktop Kanban "Completed" column — which reads only recentIssues — drops
// release-shipped issues even though they were closed. This guards against the
// step silently disappearing from release.md again.
test("release.md teardown appends child issues to history (append-history issue)", () => {
  const filePath = path.join(COMMANDS_DIR, "release.md");
  assert.ok(
    fs.existsSync(filePath),
    `release.md not found at ${filePath}`
  );
  const content = fs.readFileSync(filePath, "utf-8");
  assert.match(
    content,
    /state\.mjs\s+append-history\s+issue/,
    `release.md must invoke 'state.mjs append-history issue' in its teardown so ` +
    `release-shipped child issues land in history.recentIssues and stay visible ` +
    `in the desktop Kanban Completed column (issue #219).`
  );
});

// Source-scan guard for issue #275: once every state.json / plan-file direct
// write has a dedicated shim subcommand (state.mjs parallel/heal-attempt/enrich/
// release-wave, plan.mjs phase/verify-criteria/audited), NO command file may
// keep an "acknowledged direct-JSON write" / "shim does not expose" escape
// hatch. This pins the deletion: a future edit can't quietly reintroduce a raw
// JSON mutation under cover of an acknowledgement paragraph.
//
// IMPORTANT: yolo.md's "Legacy: direct JSON" section is a PATH-RESOLUTION
// fallback (plugin-only installs where `.claude/tiki/scripts/` was never copied
// — issue #268), NOT a surface-gap acknowledgement. The regexes below target the
// acknowledgement phrasings ("...write acknowledged", "shim does not expose",
// "write <field> directly in (the) JSON") and deliberately do NOT match the bare
// words "direct JSON" or yolo's "fall back to the direct-JSON write", so that
// fallback stays untouched.
const FORBIDDEN_ACK_PHRASES = [
  /direct[- ]JSON write acknowledged/i,
  /direct[- ]JSON write is acknowledged/i,
  /shim does not expose/i,
  /write [^\n]*directly in (the )?JSON/i,
];

test("no command file keeps an acknowledged direct-JSON-write escape hatch (issue #275)", () => {
  const failures = [];

  const files = fs
    .readdirSync(COMMANDS_DIR)
    .filter((f) => f.endsWith(".md"));

  for (const file of files) {
    const content = fs.readFileSync(path.join(COMMANDS_DIR, file), "utf-8");
    for (const re of FORBIDDEN_ACK_PHRASES) {
      const match = content.match(re);
      if (match) {
        failures.push(`${file}: matched forbidden phrase /${re.source}/ → "${match[0]}"`);
      }
    }
  }

  assert.equal(
    failures.length,
    0,
    `Direct-JSON-write acknowledgement reintroduced:\n  - ${failures.join("\n  - ")}\n\n` +
    `Every state.json / plan-file mutation now has a dedicated shim subcommand ` +
    `(state.mjs parallel/heal-attempt/enrich/release-wave, plan.mjs phase/` +
    `verify-criteria/audited). Command files MUST call those instead of writing ` +
    `JSON directly (issue #275). yolo.md's plugin-only "Legacy: direct JSON" ` +
    `path-resolution fallback is exempt and is NOT matched by these regexes.`
  );
});
