/**
 * Independent verification (#314, slices 2-5 of docs/SELF-IMPROVEMENT.md).
 *
 *   SC1  A plan with an `auto` criterion and no `check` fails AUDIT
 *        (plan.mjs audit-check, plan.mjs audited, state.mjs step AUDIT ok).
 *   SC2  `red-check` fails when a check already passes on the base commit
 *        (tdd: required); preferred records a warning; off skips.
 *   SC3  `verified: true` is only ever set with stored evidence
 *        (verify-criteria --run, verify-manual; never phase completion).
 *   SC5  SHIP refuses without passing evidence newer than the red evidence
 *        (plan.mjs ship-check and state.mjs ship-finalize).
 *   lock The PreToolUse lock hook blocks Edit/Write to locked test files while
 *        the issue is executing at EXECUTE, and is registered everywhere.
 *
 * Checks are real shell commands (`node check.js`) run by the real CLI, so the
 * evidence fields (exit code, output hash, tail, commit) are produced end to
 * end. node:test, Node built-ins only.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { auditCriteriaProblems, evidenceProves, shipGateProblems, parseExpect } from "../scripts/state.mjs";
import { validatePlan, outputTail } from "../scripts/plan.mjs";
import { matchesLocked } from "../scripts/lock-hook.mjs";
import { HOOK_COMMANDS, LOCK_HOOK_MATCHER } from "../install.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRAMEWORK = path.resolve(__dirname, "..");
const ROOT = path.resolve(FRAMEWORK, "..", "..");
const SCRIPTS = path.join(FRAMEWORK, "scripts");
const PLAN = path.join(SCRIPTS, "plan.mjs");
const STATE = path.join(SCRIPTS, "state.mjs");
const LOCK_HOOK = path.join(SCRIPTS, "lock-hook.mjs");
const COMMANDS = path.join(FRAMEWORK, "commands");

const tmp = [];
after(() => {
  for (const d of tmp) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* best-effort cleanup */
    }
  }
});

/** A project dir: real git repo (for the commit sha), .tiki/plans, a check script. */
function project({ git = false, config } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tiki-314-")));
  tmp.push(dir);
  if (git) {
    const g = (...a) => spawnSync("git", a, { cwd: dir, encoding: "utf-8" });
    g("init", "-q");
    g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
  } else {
    fs.mkdirSync(path.join(dir, ".git"));
  }
  fs.mkdirSync(path.join(dir, ".tiki", "plans"), { recursive: true });
  // check.js prints "<name>: ok" when <name>.done exists, else "<name>: missing"
  // and exits 1. `node check.js <name>` works in bash, sh and cmd alike.
  fs.writeFileSync(
    path.join(dir, "check.js"),
    "const n=process.argv[2];const ok=require('fs').existsSync(n+'.done');" +
      "console.log(n+': '+(ok?'ok':'missing'));process.exit(ok?0:1);\n"
  );
  if (config) fs.writeFileSync(path.join(dir, ".tiki", "config.json"), JSON.stringify(config));
  return dir;
}

const auto = (id, name, extra = {}) => ({
  id,
  description: `${name} works`,
  kind: "auto",
  check: { command: `node check.js ${name}`, expect: `${name}: ok` },
  ...extra,
});

function writePlan(dir, num, { criteria, phases, ...rest } = {}) {
  const plan = {
    schemaVersion: 1,
    issue: { number: num, title: `issue ${num}` },
    createdAt: "2026-12-01T00:00:00.000Z",
    successCriteria: criteria ?? [],
    phases: phases ?? [
      { number: 1, title: "Write failing checks", status: "pending", content: "tests", testFirst: true, files: ["tests/widget.test.js", "./tests/other.test.js"] },
      { number: 2, title: "Implement", status: "pending", content: "impl", files: ["src/widget.js"] },
    ],
    coverageMatrix: Object.fromEntries((criteria ?? []).map((c) => [c.id, [2]])),
    ...rest,
  };
  fs.writeFileSync(path.join(dir, ".tiki", "plans", `issue-${num}.json`), JSON.stringify(plan, null, 2));
  return plan;
}

const readPlan = (dir, num) => JSON.parse(fs.readFileSync(path.join(dir, ".tiki", "plans", `issue-${num}.json`), "utf-8"));
const tp = (dir) => ["--tiki-path", path.join(dir, ".tiki")];
const plan = (dir, args) => spawnSync(process.execPath, [PLAN, ...args, ...tp(dir), "--cwd", dir], { cwd: dir, encoding: "utf-8" });
const planNoCwd = (dir, args) => spawnSync(process.execPath, [PLAN, ...args, ...tp(dir)], { cwd: dir, encoding: "utf-8" });
const state = (dir, args) => spawnSync(process.execPath, [STATE, ...args, ...tp(dir)], { cwd: dir, encoding: "utf-8" });
const done = (dir, name) => fs.writeFileSync(path.join(dir, `${name}.done`), "");

function writeState(dir, entries) {
  fs.writeFileSync(
    path.join(dir, ".tiki", "state.json"),
    JSON.stringify({ schemaVersion: 1, activeWork: entries, history: {} }, null, 2)
  );
}

const entry = (num, status, step) => ({
  type: "issue",
  issue: { number: num, title: `issue ${num}` },
  status,
  pipelineStep: step,
  createdAt: "2026-12-01T00:00:00.000Z",
  lastActivity: "2026-12-01T00:00:00.000Z",
});

// ---------------------------------------------------------------------------
// SC1: AUDIT rejects an auto criterion without a check.
// ---------------------------------------------------------------------------

test("SC1: audit-check fails an auto criterion without a check, warns on a legacy one", () => {
  const dir = project();
  writePlan(dir, 10, {
    criteria: [
      { id: "SC1", description: "no check", kind: "auto" },
      { id: "SC2", description: "legacy" },
      auto("SC3", "good"),
    ],
  });
  const r = planNoCwd(dir, ["audit-check", "10"]);
  assert.equal(r.status, 1, r.stdout);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.errors.length, 1);
  assert.match(out.errors[0], /^SC1: auto criterion has no check/);
  assert.match(out.warnings.join("\n"), /SC2: no kind; treated as a legacy manual criterion/);
  assert.deepEqual(out.auto, ["SC1", "SC3"]);

  writePlan(dir, 11, { criteria: [auto("SC1", "good"), { id: "SC2", description: "looks", kind: "manual" }] });
  const ok = planNoCwd(dir, ["audit-check", "11"]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).ok, true);
});

test("SC1: audit rule catches an empty command/expect, a bad regex and an unknown kind", () => {
  const { errors } = auditCriteriaProblems({
    successCriteria: [
      { id: "SC1", description: "a", kind: "auto", check: { command: " ", expect: "x" } },
      { id: "SC2", description: "b", kind: "auto", check: { command: "x", expect: "" } },
      { id: "SC3", description: "c", kind: "auto", check: { command: "x", expect: "/(unclosed/" } },
      { id: "SC4", description: "d", kind: "sometimes" },
      { id: "SC5", description: "e", kind: "manual" },
    ],
  });
  assert.equal(errors.length, 4, errors.join("\n"));
  assert.deepEqual(errors.map((e) => e.split(":")[0]), ["SC1", "SC2", "SC3", "SC4"]);
});

test("SC1: `state.mjs step AUDIT --outcome ok` and `plan.mjs audited` refuse such a plan", () => {
  const dir = project();
  writePlan(dir, 12, { criteria: [{ id: "SC1", description: "no check", kind: "auto" }] });
  for (const step of ["GET", "REVIEW", "PLAN", "AUDIT"]) {
    const r = state(dir, ["step", "issue:12", step, "--title", "t"]);
    assert.equal(r.status, 0, `${step}: ${r.stdout}${r.stderr}`);
  }
  const rej = state(dir, ["step", "issue:12", "AUDIT", "--outcome", "ok"]);
  assert.equal(rej.status, 1);
  assert.match(rej.stdout, /TIKI-STATE: REJECTED issue:12 step=AUDIT outcome=ok: .*SC1: auto criterion has no check/);
  assert.equal(readPlan(dir, 12).audited, undefined, "the plan must not be marked audited");

  const aud = planNoCwd(dir, ["audited", "12"]);
  assert.equal(aud.status, 1);
  assert.match(aud.stderr, /refusing to mark issue 12 audited/);
  assert.equal(readPlan(dir, 12).audited, undefined);

  // Fixed plan: both paths accept it.
  writePlan(dir, 12, { criteria: [auto("SC1", "widget")] });
  const okStep = state(dir, ["step", "issue:12", "AUDIT", "--outcome", "ok"]);
  assert.equal(okStep.status, 0, okStep.stdout + okStep.stderr);
  assert.equal(readPlan(dir, 12).audited, true);
});

// ---------------------------------------------------------------------------
// SC2: red-check.
// ---------------------------------------------------------------------------

test("SC2: red-check fails (tdd required) when a check already passes on the base commit", () => {
  const dir = project({ git: true, config: { workflow: { verification: { tdd: "required" } } } });
  done(dir, "already");
  writePlan(dir, 20, { criteria: [auto("SC1", "already"), auto("SC2", "widget")] });
  const r = plan(dir, ["red-check", "20"]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.alreadyPassing, ["SC1"]);
  assert.deepEqual(out.red, ["SC2"]);
  assert.match(out.problems[0], /SC1: check already passes before implementation/);

  const p = readPlan(dir, 20);
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf-8" }).stdout.trim();
  const [sc1, sc2] = p.successCriteria;
  assert.equal(sc1.redEvidence.passed, true, "the already-passing run is recorded, not hidden");
  assert.equal(sc2.redEvidence.passed, false);
  for (const ev of [sc1.redEvidence, sc2.redEvidence]) {
    assert.equal(ev.method, "check");
    assert.equal(ev.commit, head, "red evidence records the commit it ran on");
    assert.match(ev.outputHash, /^sha256:[0-9a-f]{64}$/);
    assert.ok(!Number.isNaN(Date.parse(ev.ts)));
  }
  assert.equal(sc2.redEvidence.exitCode, 1);
  assert.match(sc2.redEvidence.tail, /widget: missing/);
  assert.deepEqual(validatePlan(p), [], "red-check output is schema-valid");
});

test("SC2: red-check records failing evidence and locks the test-first files", () => {
  const dir = project({ config: { workflow: { verification: { tdd: "required" } } } });
  writePlan(dir, 21, { criteria: [auto("SC1", "widget")] });
  const r = plan(dir, ["red-check", "21"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const p = readPlan(dir, 21);
  assert.equal(p.successCriteria[0].redEvidence.passed, false);
  assert.equal(p.successCriteria[0].verified, false);
  assert.deepEqual(p.lockedFiles, ["tests/widget.test.js", "tests/other.test.js"]);
  assert.equal(p.tddWarnings, undefined);
});

test("SC2: tdd preferred (default) records a passing check as a plan warning; off skips", () => {
  const dir = project();
  done(dir, "already");
  writePlan(dir, 22, { criteria: [auto("SC1", "already")] });
  const r = plan(dir, ["red-check", "22"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).tdd, "preferred");
  assert.match(readPlan(dir, 22).tddWarnings[0], /SC1: check already passes/);
  assert.match(r.stderr, /recorded in tddWarnings/);

  const off = project({ config: { workflow: { verification: { tdd: "off" } } } });
  writePlan(off, 23, { criteria: [auto("SC1", "widget")] });
  const s = plan(off, ["red-check", "23"]);
  assert.equal(s.status, 0);
  assert.equal(JSON.parse(s.stdout).skipped, true);
  assert.equal(readPlan(off, 23).successCriteria[0].redEvidence, undefined);
});

test("SC2: red-check refuses a plan that fails the criteria audit", () => {
  const dir = project();
  writePlan(dir, 24, { criteria: [{ id: "SC1", description: "x", kind: "auto" }] });
  const r = plan(dir, ["red-check", "24"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /fails the criteria audit/);
});

// ---------------------------------------------------------------------------
// SC3: verified only with stored evidence.
// ---------------------------------------------------------------------------

test("SC3: verify-criteria --run stores evidence and sets verified only when it passes", () => {
  const dir = project({ git: true });
  writePlan(dir, 30, {
    criteria: [auto("SC1", "widget"), auto("SC2", "gadget"), { id: "SC3", description: "looks", kind: "manual" }],
    phases: [{ number: 1, title: "All", status: "completed", content: "x" }],
  });
  assert.equal(plan(dir, ["red-check", "30"]).status, 0);

  done(dir, "widget");
  const r = plan(dir, ["verify-criteria", "30", "--run"]);
  assert.equal(r.status, 1, "a failing check exits 1");
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.failed, ["SC2"]);
  assert.deepEqual(out.verified, ["SC1"]);
  assert.match(r.stderr, /SC2 check failed: node check.js gadget/);

  let p = readPlan(dir, 30);
  const [sc1, sc2, sc3] = p.successCriteria;
  assert.equal(sc1.verified, true);
  assert.equal(sc1.verifiedAt, sc1.evidence.ts);
  assert.ok(Date.parse(sc1.evidence.ts) > Date.parse(sc1.redEvidence.ts), "evidence newer than red");
  assert.deepEqual(
    { method: sc1.evidence.method, passed: sc1.evidence.passed, exitCode: sc1.evidence.exitCode, matched: sc1.evidence.matched, command: sc1.evidence.command },
    { method: "check", passed: true, exitCode: 0, matched: true, command: "node check.js widget" }
  );
  assert.match(sc1.evidence.tail, /widget: ok/);
  assert.match(sc1.evidence.commit, /^[0-9a-f]{40}$/);
  assert.equal(sc2.verified, false);
  assert.equal(sc2.evidence.passed, false);
  assert.equal(sc3.verified, false, "a manual criterion is untouched by --run, even with its phase completed");
  assert.deepEqual(validatePlan(p), []);

  done(dir, "gadget");
  const r2 = plan(dir, ["verify-criteria", "30", "--run", "--only", "SC2"]);
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(JSON.parse(r2.stdout).ran.map((x) => x.id), ["SC2"]);
  p = readPlan(dir, 30);
  assert.deepEqual(p.successCriteria.map((c) => c.verified), [true, true, false]);
});

test("SC3: exit 0 alone is not enough, expect must match; a regex expect works", () => {
  const dir = project();
  done(dir, "widget");
  writePlan(dir, 31, {
    criteria: [
      auto("SC1", "widget", { check: { command: "node check.js widget", expect: "something else" } }),
      auto("SC2", "widget", { check: { command: "node check.js widget", expect: "/^widget:\\s+OK$/mi" } }),
    ],
  });
  const r = plan(dir, ["verify-criteria", "31", "--run"]);
  assert.equal(r.status, 1);
  const [sc1, sc2] = readPlan(dir, 31).successCriteria;
  assert.equal(sc1.evidence.exitCode, 0);
  assert.equal(sc1.evidence.matched, false);
  assert.equal(sc1.verified, false);
  assert.equal(sc2.verified, true);
  assert.equal(parseExpect("/a+/").kind, "regex");
  assert.equal(parseExpect("a+").kind, "substring");
});

test("SC3: a check that exceeds its timeout fails with timedOut evidence and its process tree is killed", () => {
  const dir = project();
  // slow.js writes late.txt after 3 s. The check runs it through a shell, so
  // killing only the shell would leave it running (and writing).
  fs.writeFileSync(path.join(dir, "slow.js"), "setTimeout(function(){require('fs').writeFileSync('late.txt','x')},3000);\n");
  writePlan(dir, 32, {
    criteria: [auto("SC1", "slow", { check: { command: "node slow.js", expect: "x", timeoutSeconds: 1 } })],
  });
  const r = plan(dir, ["verify-criteria", "32", "--run"]);
  assert.equal(r.status, 1);
  const ev = readPlan(dir, 32).successCriteria[0].evidence;
  assert.equal(ev.timedOut, true);
  assert.equal(ev.passed, false);
  assert.equal(ev.exitCode, -1);
  assert.match(ev.tail, /timed out after 1s; process tree killed/);
  spawnSync(process.execPath, ["-e", "setTimeout(function(){},3500)"]);
  assert.equal(fs.existsSync(path.join(dir, "late.txt")), false, "the timed-out check must not keep running");
});

test("SC3: output over the cap fails the check", () => {
  const dir = project({ config: { workflow: { verification: { maxOutputBytes: 2048 } } } });
  fs.writeFileSync(path.join(dir, "loud.js"), "process.stdout.write('y'.repeat(100000));\n");
  writePlan(dir, 35, { criteria: [auto("SC1", "loud", { check: { command: "node loud.js", expect: "y" } })] });
  assert.equal(plan(dir, ["verify-criteria", "35", "--run"]).status, 1);
  const ev = readPlan(dir, 35).successCriteria[0].evidence;
  assert.equal(ev.passed, false);
  assert.match(ev.tail, /output exceeded 2048 bytes/);
});

test("SC3: verify-manual records who/when, and refuses an auto criterion", () => {
  const dir = project();
  writePlan(dir, 33, { criteria: [auto("SC1", "widget"), { id: "SC2", description: "looks", kind: "manual" }, { id: "SC3", description: "legacy" }] });
  const refused = planNoCwd(dir, ["verify-manual", "33", "SC1", "--by", "user"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /only a passing check proves it/);
  assert.equal(planNoCwd(dir, ["verify-manual", "33", "SC2"]).status, 1, "--by is required");

  const ok = planNoCwd(dir, ["verify-manual", "33", "SC2", "--by", "user", "--note", "checked the sidebar"]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(planNoCwd(dir, ["verify-manual", "33", "SC3", "--by", "eric"]).status, 0);
  const [sc1, sc2, sc3] = readPlan(dir, 33).successCriteria;
  assert.equal(sc1.verified, false);
  assert.equal(sc2.verified, true);
  assert.deepEqual(
    { method: sc2.evidence.method, by: sc2.evidence.by, note: sc2.evidence.note },
    { method: "manual", by: "user", note: "checked the sidebar" }
  );
  assert.equal(sc2.verifiedAt, sc2.evidence.ts);
  assert.equal(sc3.verified, true);
  assert.equal(sc3.evidence.by, "eric");
});

test("SC3: verified:true is never written without evidence that proves it (every subcommand)", () => {
  const dir = project();
  done(dir, "widget");
  // A mix of every state a criterion can be in, including stale verified:true
  // flags that nothing backs.
  const ts = (d) => `2026-12-0${d}T00:00:00.000Z`;
  const criteria = [];
  let n = 1;
  for (const kind of [undefined, "manual", "auto"]) {
    for (const ev of [undefined, { method: "manual", passed: true, ts: ts(2), by: "u" }, { method: "check", passed: true, ts: ts(2), command: "node check.js widget" }, { method: "check", passed: false, ts: ts(2), command: "node check.js widget" }]) {
      for (const red of [undefined, { method: "check", passed: false, ts: ts(1) }, { method: "check", passed: false, ts: ts(3) }]) {
        const c = { id: `SC${n++}`, description: "c", verified: true, verifiedAt: ts(1) };
        if (kind) c.kind = kind;
        if (kind === "auto") c.check = { command: "node check.js widget", expect: "widget: ok" };
        if (ev) c.evidence = ev;
        if (red) c.redEvidence = red;
        criteria.push(c);
      }
    }
  }
  writePlan(dir, 34, { criteria, phases: [{ number: 1, title: "P", status: "completed", content: "x" }] });

  const assertInvariant = (label) => {
    for (const c of readPlan(dir, 34).successCriteria) {
      if (c.verified === true) {
        assert.ok(c.evidence, `${label}: ${c.id} verified without evidence`);
        assert.ok(evidenceProves(c), `${label}: ${c.id} verified but its evidence does not prove it`);
        assert.equal(c.verifiedAt, c.evidence.ts, `${label}: ${c.id} verifiedAt is the evidence time`);
      }
    }
  };
  assert.equal(plan(dir, ["verify-criteria", "34"]).status, 0);
  assertInvariant("verify-criteria");
  const verifiedBefore = readPlan(dir, 34).successCriteria.filter((c) => c.verified).length;
  assert.ok(verifiedBefore > 0 && verifiedBefore < criteria.length, "fixture covers both outcomes");
  plan(dir, ["verify-criteria", "34", "--run"]);
  assertInvariant("verify-criteria --run");
  plan(dir, ["red-check", "34"]);
  assertInvariant("red-check");
  // Every auto criterion is red-checked after its old evidence: none may stay verified.
  assert.ok(readPlan(dir, 34).successCriteria.filter((c) => c.kind === "auto").every((c) => c.verified === false));
  plan(dir, ["verify-criteria", "34", "--run"]);
  assertInvariant("verify-criteria --run after red-check");
  assert.ok(readPlan(dir, 34).successCriteria.filter((c) => c.kind === "auto").every((c) => c.verified === true));
});

// ---------------------------------------------------------------------------
// SC5: the SHIP gate.
// ---------------------------------------------------------------------------

test("SC5: ship-check refuses without passing evidence newer than red, then allows", () => {
  const dir = project();
  writePlan(dir, 50, { criteria: [auto("SC1", "widget"), { id: "SC2", description: "looks", kind: "manual" }] });
  let r = planNoCwd(dir, ["ship-check", "50"]);
  assert.equal(r.status, 1);
  assert.match(JSON.parse(r.stdout).problems[0], /SC1: no check evidence/);
  assert.match(JSON.parse(r.stdout).warnings[0], /SC2: manual criterion not confirmed/);

  assert.equal(plan(dir, ["red-check", "50"]).status, 0);
  assert.equal(plan(dir, ["verify-criteria", "50", "--run"]).status, 1);
  r = planNoCwd(dir, ["ship-check", "50"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /SC1: last check run failed/);

  done(dir, "widget");
  assert.equal(plan(dir, ["verify-criteria", "50", "--run"]).status, 0);
  r = planNoCwd(dir, ["ship-check", "50"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);

  // A red run AFTER the passing one (e.g. red-check re-run) invalidates it.
  const p = readPlan(dir, 50);
  p.successCriteria[0].redEvidence.ts = new Date(Date.parse(p.successCriteria[0].evidence.ts) + 1000).toISOString();
  fs.writeFileSync(path.join(dir, ".tiki", "plans", "issue-50.json"), JSON.stringify(p));
  r = planNoCwd(dir, ["ship-check", "50"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not newer than the red evidence/);
});

test("SC5: under tdd required the gate also needs failing red evidence", () => {
  const plan = {
    successCriteria: [
      { id: "SC1", description: "x", kind: "auto", check: { command: "c", expect: "e" }, evidence: { method: "check", passed: true, ts: "2026-12-02T00:00:00.000Z", command: "c" } },
    ],
  };
  assert.deepEqual(shipGateProblems(plan, { tdd: "preferred" }).problems, []);
  assert.match(shipGateProblems(plan, { tdd: "required" }).problems[0], /tdd is required but there is no failing red evidence/);
  // A legacy-only plan always passes the gate (old plans keep shipping).
  assert.deepEqual(shipGateProblems({ successCriteria: [{ id: "SC1", description: "x" }] }, { tdd: "required" }).problems, []);
});

test("SC5: state.mjs ship-finalize refuses without evidence and writes nothing", () => {
  const dir = project();
  writePlan(dir, 51, { criteria: [auto("SC1", "widget")] });
  writeState(dir, { "issue:51": entry(51, "shipping", "SHIP") });

  const r = state(dir, ["ship-finalize", "issue:51"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /TIKI-STATE: REJECTED issue:51 step=SHIP outcome=ok: ship gate: SC1: no check evidence/);
  const s = JSON.parse(fs.readFileSync(path.join(dir, ".tiki", "state.json"), "utf-8"));
  assert.ok(s.activeWork["issue:51"], "the entry is kept");
  assert.equal((s.history.recentIssues || []).length, 0, "no history record");
  assert.ok(fs.existsSync(path.join(dir, ".tiki", "plans", "issue-51.json")), "the plan is not archived");

  done(dir, "widget");
  assert.equal(plan(dir, ["verify-criteria", "51", "--run"]).status, 0);
  const ok = state(dir, ["ship-finalize", "issue:51"]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.ok(fs.existsSync(path.join(dir, ".tiki", "plans", "archive", "issue-51.json")));
});

// ---------------------------------------------------------------------------
// Lock hook (PreToolUse).
// ---------------------------------------------------------------------------

function runHook(dir, input) {
  return spawnSync(process.execPath, [LOCK_HOOK], { cwd: dir, input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf-8" });
}

test("lock: the PreToolUse hook blocks Edit/Write to a locked test while the issue is executing", () => {
  const dir = project();
  writePlan(dir, 60, { criteria: [auto("SC1", "widget")], lockedFiles: ["tests/widget.test.js"] });
  writeState(dir, { "issue:60": entry(60, "executing", "EXECUTE") });
  const call = (tool, file, extra = {}) => ({ cwd: dir, hook_event_name: "PreToolUse", tool_name: tool, tool_input: { file_path: file, ...extra } });

  for (const tool of ["Edit", "Write", "MultiEdit"]) {
    const r = runHook(dir, call(tool, path.join(dir, "tests", "widget.test.js")));
    assert.equal(r.status, 2, `${tool} must be blocked`);
    assert.match(r.stderr, /tests\/widget\.test\.js is a locked test for issue #60/);
    assert.match(r.stderr, /Do not edit a locked test to make it pass/);
    assert.match(r.stderr, /plan\.mjs unlock 60 --file tests\/widget\.test\.js/);
  }
  assert.equal(runHook(dir, call("Edit", "tests/widget.test.js")).status, 2, "relative path");
  assert.equal(runHook(dir, { cwd: dir, tool_name: "NotebookEdit", tool_input: { notebook_path: path.join(dir, "tests", "widget.test.js") } }).status, 2);

  // Allowed: implementation files, read-only tools, garbage input.
  assert.equal(runHook(dir, call("Edit", path.join(dir, "src", "widget.js"))).status, 0);
  assert.equal(runHook(dir, call("Read", path.join(dir, "tests", "widget.test.js"))).status, 0);
  assert.equal(runHook(dir, "not json").status, 0, "fail open");
});

test("lock: no block outside EXECUTE/executing, and unlock lifts it with a recorded reason", () => {
  const dir = project();
  writePlan(dir, 61, { criteria: [auto("SC1", "widget")], lockedFiles: ["tests/widget.test.js"] });
  const target = { cwd: dir, tool_name: "Edit", tool_input: { file_path: path.join(dir, "tests", "widget.test.js") } };

  writeState(dir, { "issue:61": entry(61, "paused", "EXECUTE") });
  assert.equal(runHook(dir, target).status, 0, "paused: the user may fix the test");
  writeState(dir, { "issue:61": entry(61, "planning", "PLAN") });
  assert.equal(runHook(dir, target).status, 0, "before EXECUTE (phase 0 writes the tests)");
  writeState(dir, { "issue:61": entry(61, "executing", "EXECUTE") });
  assert.equal(runHook(dir, target).status, 2);

  assert.equal(planNoCwd(dir, ["unlock", "61", "--file", "tests/widget.test.js"]).status, 1, "--reason required");
  const u = planNoCwd(dir, ["unlock", "61", "--file", "tests/widget.test.js", "--reason", "assertion was wrong"]);
  assert.equal(u.status, 0, u.stderr);
  const p = readPlan(dir, 61);
  assert.deepEqual(p.lockedFiles, []);
  assert.equal(p.unlocks[0].file, "tests/widget.test.js");
  assert.equal(p.unlocks[0].reason, "assertion was wrong");
  assert.deepEqual(validatePlan(p), []);
  assert.equal(runHook(dir, target).status, 0, "unlocked");
});

test("lock: a worktree path ending in the locked repo-relative path matches", () => {
  const wt = path.join(os.tmpdir(), "repo", ".claude", "worktrees", "rel-9", "tests", "widget.test.js");
  assert.equal(matchesLocked(wt, "tests/widget.test.js"), true);
  assert.equal(matchesLocked(wt, "./tests/widget.test.js"), true);
  assert.equal(matchesLocked(wt, "widget.test.js"), true);
  assert.equal(matchesLocked(path.join(os.tmpdir(), "repo", "tests", "mywidget.test.js"), "widget.test.js"), false, "whole path segments only");
  assert.equal(matchesLocked(wt, "src/widget.test.js"), false);
});

test("lock: the hook is registered in the plugin hooks.json, install.js and the repo settings.json", () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(FRAMEWORK, "hooks", "hooks.json"), "utf-8"));
  const pg = plugin.hooks.PreToolUse;
  assert.equal(pg.length, 1);
  assert.equal(pg[0].matcher, LOCK_HOOK_MATCHER);
  assert.equal(pg[0].hooks[0].command, 'node "${CLAUDE_PLUGIN_ROOT}/scripts/lock-hook.mjs"');

  assert.deepEqual(HOOK_COMMANDS.PreToolUse, {
    cmd: "node .claude/tiki/scripts/lock-hook.mjs",
    marker: "lock-hook.mjs",
    matcher: "Edit|Write|MultiEdit|NotebookEdit",
  });
  const settings = JSON.parse(fs.readFileSync(path.join(ROOT, ".claude", "settings.json"), "utf-8"));
  const sg = settings.hooks.PreToolUse.find((g) => g.hooks.some((h) => h.command === HOOK_COMMANDS.PreToolUse.cmd));
  assert.ok(sg, "repo settings.json runs the lock hook");
  assert.equal(sg.matcher, LOCK_HOOK_MATCHER);

  // The desktop installer table lists the same hook with the same matcher.
  const rs = fs.readFileSync(path.join(ROOT, "apps", "desktop", "src-tauri", "src", "commands.rs"), "utf-8");
  assert.match(rs, /"PreToolUse",\s*"node \.claude\/tiki\/scripts\/lock-hook\.mjs",\s*"lock-hook\.mjs",\s*Some\("Edit\|Write\|MultiEdit\|NotebookEdit"\)/);
});

// ---------------------------------------------------------------------------
// Schema + helpers.
// ---------------------------------------------------------------------------

test("schema: evidence-bearing plans validate; legacy plans without kind still validate", () => {
  const base = { schemaVersion: 1, issue: { number: 1, title: "t" }, createdAt: "2026-12-01T00:00:00.000Z", phases: [{ number: 1, title: "p", status: "pending", content: "c", testFirst: true }] };
  assert.deepEqual(validatePlan({ ...base, successCriteria: [{ id: "SC1", description: "legacy", verified: true }] }), []);
  assert.deepEqual(
    validatePlan({
      ...base,
      lockedFiles: ["a.test.js"],
      tddWarnings: ["w"],
      successCriteria: [{
        id: "SC1", description: "d", kind: "auto",
        check: { command: "c", expect: "e", timeoutSeconds: 5 },
        evidence: { method: "check", passed: true, ts: "2026-12-02T00:00:00.000Z", exitCode: 0, matched: true, timedOut: false, durationMs: 3, outputHash: `sha256:${"a".repeat(64)}`, tail: "ok", commit: "abc", command: "c" },
        redEvidence: { method: "check", passed: false, ts: "2026-12-01T00:00:00.000Z" },
      }],
    }),
    []
  );
  const bad = validatePlan({ ...base, successCriteria: [{ id: "SC1", description: "d", kind: "sometimes", check: { command: "c" } }] });
  assert.ok(bad.some((e) => /kind: must be one of auto, manual/.test(e)), bad.join("\n"));
  assert.ok(bad.some((e) => /check: missing required property 'expect'/.test(e)), bad.join("\n"));
});

test("outputTail keeps the last 20 lines and at most 2000 characters", () => {
  const many = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n") + "\n\n";
  const tail = outputTail(many);
  assert.equal(tail.split("\n").length, 20);
  assert.ok(tail.endsWith("line 49"));
  assert.equal(outputTail("x".repeat(5000)).length, 2000);
});

// ---------------------------------------------------------------------------
// Command prose: the scripts are called where the pipeline needs them.
// ---------------------------------------------------------------------------

const cmd = (f) => fs.readFileSync(path.join(COMMANDS, f), "utf-8").replace(/\r\n/g, "\n");

test("commands: review/plan ask for executable checks; audit runs audit-check", () => {
  assert.match(cmd("review.md"), /kind[\s\S]*`auto`[\s\S]*check: \{ command, expect \}/);
  const planMd = cmd("plan.md");
  assert.match(planMd, /<executable-criteria>/);
  assert.match(planMd, /"kind": "auto"/);
  assert.match(planMd, /"testFirst": true/);
  assert.match(planMd, /Phase 0: write failing checks/);
  assert.match(cmd("audit.md"), /node \.claude\/tiki\/scripts\/plan\.mjs audit-check \{number\}/);
});

test("commands: execute runs red-check before implementation, verify-criteria --run after, and forbids editing locked tests", () => {
  const ex = cmd("execute.md");
  assert.match(ex, /node \.claude\/tiki\/scripts\/plan\.mjs red-check \{number\}/);
  assert.match(ex, /step issue:\{number\} EXECUTE --outcome pause --reason "red-check failed"/);
  assert.match(ex, /node \.claude\/tiki\/scripts\/plan\.mjs verify-criteria \{number\} --run/);
  const heal = ex.slice(ex.indexOf("<auto-heal>"), ex.indexOf("</auto-heal>"));
  assert.match(heal, /Never edit a locked test to make it pass/);
  assert.doesNotMatch(heal, /Decide whether the test's expectation or the implementation is correct/);
  assert.doesNotMatch(ex, /all covering phases complete" rule/, "the phase-completion rule is gone");
  // red-check sits before the phase loop's implementation phases.
  assert.ok(ex.indexOf("<test-first>") < ex.indexOf("<parallel-execution>"));
});

test("commands: ship runs ship-check and records the gate refusal as a pause", () => {
  const ship = cmd("ship.md");
  const gate = ship.indexOf("node .claude/tiki/scripts/plan.mjs ship-check {number}");
  assert.ok(gate > 0);
  assert.ok(gate < ship.indexOf("node .claude/tiki/scripts/state.mjs ship-finalize issue:{number}"), "gate before finalize");
  assert.match(ship, /step issue:\{number\} SHIP --outcome pause --reason "ship gate: criteria lack passing evidence"/);
  assert.match(ship, /plan\.mjs verify-manual \{number\} \{SC id\} --by user/);
});
