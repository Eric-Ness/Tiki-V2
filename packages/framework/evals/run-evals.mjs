#!/usr/bin/env node

/**
 * Tiki eval suite (docs/SELF-IMPROVEMENT.md, Loop B / B1): one answer key for
 * "does the framework keep state honest", in three tiers.
 *
 *   static    the guard tests that lint command files and contracts (they
 *             already exist as node:test files; this tier runs them as one
 *             score instead of duplicating them).
 *   golden    every golden fixture workspace (packages/shared/fixtures/
 *             tiki-workspaces + framework fixtures) is checked against the
 *             invariants; golden.json says which invariants each one MUST
 *             violate (the drift fixtures) — every other invariant must hold.
 *   scenario  scenarios/*.json: copy a fixture, drive it through the real
 *             scripts (state.mjs, plan.mjs, the reconciler in-process with
 *             GitHub and git injected, desktop writes mirrored from
 *             commands.rs), then assert invariants and expected state.
 *
 * Rule (CLAUDE.md): a state or sync bug is not closed until it has an eval
 * case here. A case for a bug that is not fixed yet carries
 * `"knownFailure": "#N"`: it is reported but does not fail the run, and it
 * FAILS the run once it starts passing, so the marker gets removed with the fix.
 *
 * Usage:
 *   node packages/framework/evals/run-evals.mjs [--tier static,golden,scenario] [--only id] [--json]
 * Exit 0 when every case meets expectations, 1 otherwise.
 *
 * Node built-ins only.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkInvariants, INVARIANTS } from "../scripts/invariants.mjs";
import { reconcile } from "../scripts/reconcile-state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRAMEWORK = path.resolve(__dirname, "..");
const REPO = path.resolve(FRAMEWORK, "..", "..");
const SCRIPTS = path.join(FRAMEWORK, "scripts");
const SHARED_FIXTURES = path.join(REPO, "packages", "shared", "fixtures", "tiki-workspaces");
const FRAMEWORK_FIXTURES = path.join(FRAMEWORK, "__tests__", "fixtures");
const SCENARIOS = path.join(__dirname, "scenarios");

/** Static tier: existing guard tests that check command files and contracts. */
export const STATIC_GUARDS = [
  "command-transition-coverage.test.mjs",
  "step-boundary.test.mjs",
  "artifact-ownership.test.mjs",
  "commands-sync.test.mjs",
  "plugin-layout.test.mjs",
  "lint-ci-guard.test.mjs",
  "transition-mutation-parity.test.mjs",
];

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Resolve a fixture name to its `tiki` directory. */
export function fixtureDir(name) {
  for (const base of [SHARED_FIXTURES, FRAMEWORK_FIXTURES]) {
    const d = path.join(base, name, "tiki");
    if (fs.existsSync(d)) return d;
  }
  throw new Error(`unknown fixture '${name}'`);
}

export function listGoldenFixtures() {
  const names = [];
  for (const base of [SHARED_FIXTURES, FRAMEWORK_FIXTURES]) {
    for (const n of fs.readdirSync(base)) {
      if (fs.existsSync(path.join(base, n, "tiki", "state.json"))) names.push(n);
    }
  }
  return names.sort();
}

const temps = [];
function copyFixture(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `tiki-eval-${name}-`));
  temps.push(root);
  const tiki = path.join(root, ".tiki");
  fs.cpSync(fixtureDir(name), tiki, { recursive: true });
  return tiki;
}
export function cleanup() {
  for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Scenario steps
// ---------------------------------------------------------------------------

function readState(tiki) {
  return JSON.parse(fs.readFileSync(path.join(tiki, "state.json"), "utf-8"));
}
function writeState(tiki, s) {
  fs.writeFileSync(path.join(tiki, "state.json"), JSON.stringify(s, null, 2) + "\n");
}

/**
 * Desktop writes, mirrored from `apply_work_action` in
 * apps/desktop/src-tauri/src/commands.rs (#311). Keep in step with it.
 */
function desktopAction(tiki, { action, workId }) {
  const s = readState(tiki);
  const now = new Date().toISOString();
  const w = s.activeWork?.[workId];
  if (!w) throw new Error(`desktop ${action}: ${workId} not in activeWork`);
  if (action === "remove") {
    delete s.activeWork[workId];
    s.history.removed = [...(s.history.removed || []).filter((r) => r.workId !== workId), { workId, removedAt: now }];
  } else if (action === "pause") {
    w.status = "paused";
    w.lastActivity = now;
  } else if (action === "reset") {
    w.status = "pending";
    w.pipelineStep = "GET";
    delete w.phase;
    delete w.parallelExecution;
    delete w.error;
    w.lastActivity = now;
  } else throw new Error(`unknown desktop action '${action}'`);
  writeState(tiki, s);
}

function runStep(tiki, step) {
  if (step.cli) {
    const script = path.join(SCRIPTS, step.cli);
    const args = [...(step.args || [])];
    if (step.cli !== "init-project.mjs") args.push("--tiki-path", tiki);
    const r = spawnSync(process.execPath, [script, ...args], {
      encoding: "utf-8",
      input: step.input === undefined ? undefined : typeof step.input === "string" ? step.input : JSON.stringify(step.input),
      cwd: path.dirname(tiki),
      env: { ...process.env, TIKI_EVAL: "1" },
    });
    const want = step.exit ?? 0;
    if (r.status !== want) {
      return `step ${step.cli} ${(step.args || []).join(" ")}: exit ${r.status}, expected ${want}\n${(r.stdout + r.stderr).trim().slice(-600)}`;
    }
    return null;
  }
  if (step.reconcile) {
    const closed = new Set(step.reconcile.githubClosed || []);
    const tags = new Set(step.reconcile.tags || []);
    const rename = fs.renameSync;
    if (step.reconcile.stateWriteFails) {
      fs.renameSync = (from, to) => {
        if (path.basename(to) === "state.json") throw new Error("injected: state.json cannot be replaced");
        rename(from, to);
      };
    }
    try {
      reconcile(tiki, {
        fetchIssueState: (n) => (closed.has(n) ? "CLOSED" : null),
        tagExists: (v) => tags.has(v),
      });
    } finally {
      fs.renameSync = rename;
    }
    return null;
  }
  if (step.unremovableLock) {
    // A folder in the lock's place: old enough to be stale, but unlink fails.
    const lock = path.join(tiki, "state.json.lock");
    fs.mkdirSync(lock);
    fs.utimesSync(lock, new Date(0), new Date(0));
    return null;
  }
  if (step.desktop) {
    desktopAction(tiki, { action: step.desktop, workId: step.workId });
    return null;
  }
  return `unknown step ${JSON.stringify(step)}`;
}

function getPath(obj, p) {
  return p.reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/** Run one scenario. Returns { id, ok, failures[], knownFailure? }. */
export function runScenario(sc) {
  const failures = [];
  const tiki = copyFixture(sc.fixture);
  try {
    for (const step of sc.steps || []) {
      const err = runStep(tiki, step);
      if (err) {
        failures.push(err);
        break;
      }
    }
    if (failures.length === 0) {
      const expect = sc.expect || {};
      const { violations } = checkInvariants(tiki);
      const want = new Set(expect.violations || []);
      const got = new Set(violations.map((v) => v.invariant));
      for (const v of violations) if (!want.has(v.invariant)) failures.push(`unexpected violation ${v.invariant}: ${v.message}`);
      for (const w of want) if (!got.has(w)) failures.push(`expected violation ${w} did not occur`);
      const state = readState(tiki);
      for (const { path: p, equals, absent } of expect.state || []) {
        const actual = getPath(state, p);
        if (absent === true && actual !== undefined) failures.push(`state ${p.join(".")} should be absent, is ${JSON.stringify(actual)}`);
        if (equals !== undefined && JSON.stringify(actual) !== JSON.stringify(equals)) {
          failures.push(`state ${p.join(".")} is ${JSON.stringify(actual)}, expected ${JSON.stringify(equals)}`);
        }
      }
      for (const rel of expect.files || []) {
        if (!fs.existsSync(path.join(tiki, rel))) failures.push(`expected file .tiki/${rel} does not exist`);
      }
      for (const rel of expect.noFiles || []) {
        if (fs.existsSync(path.join(tiki, rel))) failures.push(`file .tiki/${rel} should not exist`);
      }
    }
  } catch (e) {
    failures.push(`error: ${e.message}`);
  }
  return { id: sc.id, issue: sc.issue, ok: failures.length === 0, failures, knownFailure: sc.knownFailure };
}

export function loadScenarios() {
  return fs
    .readdirSync(SCENARIOS)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => ({ ...JSON.parse(fs.readFileSync(path.join(SCENARIOS, f), "utf-8")), file: f }));
}

// ---------------------------------------------------------------------------
// Golden tier
// ---------------------------------------------------------------------------

export function loadGoldenExpectations() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, "golden.json"), "utf-8"));
}

export function runGolden(name, expectations = loadGoldenExpectations()) {
  const want = new Set(expectations[name] ?? []);
  const failures = [];
  if (!(name in expectations)) failures.push(`fixture '${name}' is not listed in evals/golden.json`);
  const { violations } = checkInvariants(fixtureDir(name));
  const got = new Set(violations.map((v) => v.invariant));
  for (const v of violations) if (!want.has(v.invariant)) failures.push(`unexpected violation ${v.invariant}: ${v.message}`);
  for (const w of want) if (!got.has(w)) failures.push(`expected violation ${w} did not occur`);
  return { id: `golden:${name}`, ok: failures.length === 0, failures };
}

// ---------------------------------------------------------------------------
// Static tier
// ---------------------------------------------------------------------------

function runStatic() {
  const files = STATIC_GUARDS.map((f) => path.join(FRAMEWORK, "__tests__", f));
  // Fixed reporter: the counts below are parsed from TAP, and the default
  // differs by Node version. NODE_TEST_CONTEXT would make a run started from
  // inside another test run skip its files.
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...files], {
    encoding: "utf-8",
    cwd: REPO,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  const out = r.stdout + r.stderr;
  const pass = Number(/# pass (\d+)/.exec(out)?.[1] ?? 0);
  const fail = Number(/# fail (\d+)/.exec(out)?.[1] ?? 0);
  return {
    id: "static:guards",
    ok: r.status === 0 && fail === 0 && pass > 0,
    failures: r.status === 0 ? [] : [out.split("\n").filter((l) => l.startsWith("not ok")).join("\n") || out.slice(-800)],
    detail: `${pass} pass / ${fail} fail across ${files.length} guard files`,
  };
}

// ---------------------------------------------------------------------------
// Run + report
// ---------------------------------------------------------------------------

/** Settle a result against knownFailure: expected failures pass, surprise passes fail. */
export function settle(r) {
  if (!r.knownFailure) return { ...r, status: r.ok ? "pass" : "FAIL" };
  if (r.ok) {
    return {
      ...r,
      ok: false,
      status: "FIXED?",
      failures: [`marked knownFailure ${r.knownFailure} but now passes: remove the marker`],
    };
  }
  return { ...r, ok: true, status: `known (${r.knownFailure})` };
}

export function runAll({ tiers = ["static", "golden", "scenario"], only } = {}) {
  const results = [];
  if (tiers.includes("static") && !only) results.push(settle(runStatic()));
  if (tiers.includes("golden")) {
    const exp = loadGoldenExpectations();
    for (const name of listGoldenFixtures()) {
      if (only && `golden:${name}` !== only) continue;
      results.push(settle(runGolden(name, exp)));
    }
  }
  if (tiers.includes("scenario")) {
    for (const sc of loadScenarios()) {
      if (only && sc.id !== only) continue;
      results.push(settle(runScenario(sc)));
    }
  }
  cleanup();
  return results;
}

function main() {
  const argv = process.argv.slice(2);
  let tiers;
  let only;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--tier") tiers = argv[++i].split(",");
    else if (argv[i] === "--only") only = argv[++i];
    else if (argv[i] === "--json") json = true;
    else {
      process.stderr.write(`run-evals.mjs: unknown argument ${argv[i]}\n`);
      process.exit(2);
    }
  }
  const results = runAll({ tiers, only });
  process.stdout.write(json ? JSON.stringify(results, null, 2) + "\n" : formatResults(results));
  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
}

/** The human-readable report: one line per case, its failures, then a summary. */
export function formatResults(results) {
  const lines = [];
  for (const r of results) {
    lines.push(`${r.status.padEnd(16)} ${r.id}${r.detail ? `  (${r.detail})` : ""}`);
    if (!r.ok || r.knownFailure) for (const f of r.failures) lines.push(`    ${f.replace(/\n/g, "\n    ")}`);
  }
  const ok = results.filter((r) => r.ok).length;
  const known = results.filter((r) => r.ok && r.knownFailure).length;
  lines.push(
    "",
    `EVALS: ${ok}/${results.length} ok${known ? `, ${known} known failure(s)` : ""}, ${INVARIANTS.length} invariants`
  );
  return lines.join("\n") + "\n";
}

const invokedDirectly = (() => {
  try {
    return fs.realpathSync(process.argv[1] || "") === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) main();
