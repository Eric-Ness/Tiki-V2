/** state.mjs in-process: locking, I/O failures and the pure rule functions. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { captureExit, failFs, project, tmpDir, write } from "./helpers.mjs";
import {
  addRemovalTombstone,
  appendFinding,
  appendJournalEntry,
  applyTransition,
  archivePlanFile,
  archiveReleaseDef,
  auditCriteriaProblems,
  detectParentRelease,
  journalFloor,
  lintCheck,
  pruneJournal,
  readVerificationConfig,
  requirementsProblems,
  resolveTikiPath,
  shipGateProblems,
  stepAllowsStatus,
  transitionProblem,
  withStateLock,
  writeStateAtomic,
} from "../scripts/state.mjs";

const DAY = 24 * 60 * 60 * 1000;

test("resolveTikiPath falls back to the folder when its .git entry cannot be read", (t) => {
  const root = tmpDir();
  write(path.join(root, ".git"), "gitdir: /main/.git/worktrees/w1");
  const cwd = process.cwd();
  process.chdir(root);
  try {
    failFs(t, "readFileSync", /\.git$/);
    assert.equal(resolveTikiPath(), path.join(root, ".tiki"));
  } finally {
    process.chdir(cwd);
  }
});

test("an unknown step allows no status; the step defaults to the entry's own", () => {
  assert.equal(stepAllowsStatus("NOPE", "pending"), false);
  assert.match(transitionProblem({ status: "pending", pipelineStep: "GET" }, "executing"), /contradicts step GET/);
  assert.equal(transitionProblem(null, "pending"), null);
});

test("withStateLock creates a missing .tiki and releases the lock even if cleanup fails", (t) => {
  const tiki = path.join(tmpDir(), "new", ".tiki");
  const lock = path.join(tiki, "state.json.lock");
  failFs(t, "writeSync", /./);
  const close = failFs(t, "closeSync", /./);
  const unlink = failFs(t, "unlinkSync", /state\.json\.lock$/);
  assert.equal(withStateLock(tiki, () => fs.existsSync(lock)), true);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(unlink.mock.callCount(), 1);
});

test("a stale lock is stolen", () => {
  const { tiki, file } = project({ "state.json.lock": "123" });
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file("state.json.lock"), old, old);
  assert.equal(withStateLock(tiki, () => "ran"), "ran");
  assert.equal(fs.existsSync(file("state.json.lock")), false);
});

test("a lock that vanishes between the attempt and the check is retried", (t) => {
  const { tiki, file } = project({ "state.json.lock": "123" });
  const stat = fs.statSync;
  t.mock.method(fs, "statSync", (p, ...rest) => {
    if (String(p).endsWith("state.json.lock")) fs.rmSync(p, { force: true });
    return stat(p, ...rest);
  });
  assert.equal(withStateLock(tiki, () => "ran"), "ran");
  assert.equal(fs.existsSync(file("state.json.lock")), false);
});

/** Make the lock wait end at once: each Date.now() call is one second later. */
function fastClock(t, start = Date.now()) {
  let now = start;
  t.mock.method(Date, "now", () => (now += 1000));
}

test("a held lock times out: undefined when lenient, exit 2 otherwise", (t) => {
  const { tiki, file } = project({ "state.json.lock": "123" });
  fastClock(t, fs.statSync(file("state.json.lock")).mtimeMs - 60_000);
  let ran = false;
  assert.equal(withStateLock(tiki, () => (ran = true), { lenient: true }), undefined);
  const strict = captureExit(() => withStateLock(tiki, () => (ran = true)));
  assert.equal(strict.code, 2);
  assert.match(strict.err, /timed out after 5000ms waiting for state lock/);
  assert.equal(ran, false);
});

test("a stale lock that cannot be removed times out instead of spinning forever", (t) => {
  const { tiki, file } = project({ "state.json.lock": "123" });
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(file("state.json.lock"), old, old);
  failFs(t, "unlinkSync", /state\.json\.lock$/, "EPERM");
  fastClock(t);
  assert.equal(withStateLock(tiki, () => "ran", { lenient: true }), undefined);
});

test("a lock that cannot be created at all: undefined when lenient, exit 2 otherwise", (t) => {
  const { tiki } = project();
  failFs(t, "openSync", /state\.json\.lock$/, "EACCES");
  assert.equal(withStateLock(tiki, () => "ran", { lenient: true }), undefined);
  const strict = captureExit(() => withStateLock(tiki, () => "ran"));
  assert.equal(strict.code, 2);
  assert.match(strict.err, /failed to acquire state lock .*EACCES/);
});

test("writeStateAtomic creates .tiki, and a failed write is exit 2 with the old file intact", (t) => {
  const tiki = path.join(tmpDir(), ".tiki");
  writeStateAtomic(tiki, { a: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tiki, "state.json"), "utf-8")), { a: 1 });
  failFs(t, "writeFileSync", /state\.json/, "ENOSPC");
  const r = captureExit(() => writeStateAtomic(tiki, { a: 2 }));
  assert.equal(r.code, 2);
  assert.match(r.err, /failed to write .*ENOSPC/);
  assert.deepEqual(fs.readdirSync(tiki), ["state.json"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tiki, "state.json"), "utf-8")), { a: 1 });
});

test("applyTransition on an empty state records a parallel group and clears it at SHIP", () => {
  const state = {};
  const group = { phases: [1], completedInGroup: [], totalInGroup: 1 };
  const base = { workId: "issue:1", issue: { number: 1 }, parallelExecution: group };
  assert.deepEqual(applyTransition(state, { ...base, toStatus: "executing", toStep: "EXECUTE" }).parallelExecution, group);
  const shipped = applyTransition(state, { workId: "issue:1", toStatus: "shipping", toStep: "SHIP" });
  assert.equal("parallelExecution" in shipped, false);
});

test("addRemovalTombstone keeps undated tombstones and drops expired or malformed ones", () => {
  const now = new Date();
  const state = {};
  addRemovalTombstone(state, "issue:1", now.toISOString());
  assert.deepEqual(state.history.removed, [{ workId: "issue:1", removedAt: now.toISOString() }]);
  const undated = { workId: "issue:3", removedAt: "?" };
  state.history.removed.push(null, undated, { workId: "issue:4", removedAt: new Date(now - 31 * DAY).toISOString() });
  addRemovalTombstone(state, "issue:2", now.toISOString());
  assert.deepEqual(state.history.removed.map((r) => r.workId), ["issue:1", "issue:3", "issue:2"]);
});

test("journalFloor of nothing is null", () => {
  assert.equal(journalFloor(undefined, "issue:1"), null);
});

test("appendJournalEntry and appendFinding report failure instead of throwing", () => {
  const file = write(path.join(tmpDir(), "plain-file"), "x");
  assert.equal(appendJournalEntry(file, { workId: "issue:1", step: "GET" }), false);
  assert.equal(appendFinding(file, { kind: "x" }), false);
});

const journal = (n, entry) => Array.from({ length: n }, () => JSON.stringify(entry)).join("\n") + "\n";

test("pruneJournal empties a fully shipped journal and uses the newest ship date", () => {
  const { tiki, file } = project({
    "journal.ndjson": journal(10, { workId: "issue:1", step: "GET", ts: "2026-02-01T00:00:00Z" }),
  });
  const recentIssues = [
    null,
    { number: 1, completedAt: "2026-01-01T00:00:00Z" },
    { number: 1, completedAt: "2026-03-01T00:00:00Z" },
    { number: 1, completedAt: "2025-01-01T00:00:00Z" },
  ];
  assert.equal(pruneJournal(tiki, { history: { recentIssues: recentIssues.slice(0, 2) } }), 0);
  assert.equal(pruneJournal(tiki, { history: { recentIssues } }), 10);
  assert.equal(fs.readFileSync(file("journal.ndjson"), "utf-8"), "");
});

test("pruneJournal keeps lines it cannot understand", () => {
  const shipped = journal(10, { workId: "release:v1", step: "SHIP" });
  const { tiki, file } = project({ "journal.ndjson": `{torn\n7\n${shipped}` });
  assert.equal(pruneJournal(tiki, { history: { recentReleases: [{ version: "v1" }] } }), 10);
  assert.equal(fs.readFileSync(file("journal.ndjson"), "utf-8"), "{torn\n7\n");
  assert.equal(pruneJournal(tiki, null), 0);
});

test("pruneJournal leaves the journal as it was when the rewrite fails", (t) => {
  const text = journal(10, { workId: "release:v1", step: "SHIP" });
  const { tiki, file } = project({ "journal.ndjson": text });
  const history = { recentReleases: [{ version: "v1" }] };
  failFs(t, "renameSync", /journal/);
  assert.equal(pruneJournal(tiki, { history }), 0);
  failFs(t, "unlinkSync", /journal/);
  assert.equal(pruneJournal(tiki, { history }), 0);
  assert.equal(fs.readFileSync(file("journal.ndjson"), "utf-8"), text);
});

test("archiveReleaseDef keeps the active def and cleans up when the archive write fails", (t) => {
  const { tiki, file } = project({ "releases/v1.0.json": { version: "v1.0", issues: [1] } });
  failFs(t, "writeFileSync", /v1\.0\.json/);
  assert.throws(() => archiveReleaseDef(tiki, "v1.0"), /EIO: injected writeFileSync/);
  assert.equal(fs.existsSync(file("releases/v1.0.json")), true);
  assert.deepEqual(fs.readdirSync(file("releases/archive")), []);
});

test("archivePlanFile dry run moves nothing", () => {
  const { tiki, file } = project({ "plans/issue-1.json": {} });
  const res = archivePlanFile(tiki, 1, { dryRun: true });
  assert.equal(res.status, "archived");
  assert.equal(res.dryRun, true);
  assert.equal(fs.existsSync(file("plans/issue-1.json")), true);
});

test("detectParentRelease reads both issue shapes and ignores finished or malformed releases", () => {
  const rel = (issues, extra = {}) => ({ type: "release", status: "executing", release: { issues }, ...extra });
  assert.equal(detectParentRelease(undefined, 1), undefined);
  assert.equal(detectParentRelease({ activeWork: { "release:v1": rel([{ number: 1 }]) } }, 1), "v1");
  const named = rel([1]);
  named.release.version = "1.0";
  assert.equal(detectParentRelease({ activeWork: { "release:v1": named } }, 1), "1.0");
  const ignored = { "release:v1": rel([1], { status: "completed" }), "release:v2": { type: "release" }, "release:v3": rel([null, 2]) };
  assert.equal(detectParentRelease({ activeWork: ignored }, 1), undefined);
});

test("lintCheck on an empty check finds nothing to lint", () => {
  assert.deepEqual(lintCheck(undefined), { errors: [], warnings: [] });
});

test("criteria and requirements without an id are reported as '?'", () => {
  const { errors } = auditCriteriaProblems({ successCriteria: [{ kind: "auto" }], requirements: [{}] });
  assert.deepEqual(errors, [
    "?: auto criterion has no check (needs check.command and check.expect)",
    '?: requirement "" has no success criterion and no outOfScope reason',
  ]);
  assert.deepEqual(auditCriteriaProblems(null), { errors: [], warnings: [] });
  assert.deepEqual(requirementsProblems(null), { errors: [], warnings: [] });
});

test("readVerificationConfig takes valid overrides and ignores invalid ones", () => {
  const config = (verification) => readVerificationConfig(project({ "config.json": { workflow: { verification } } }).tiki);
  const defaults = { tdd: "preferred", checkTimeoutSeconds: 120, maxOutputBytes: 16 * 1024 * 1024, shell: undefined };
  const custom = { tdd: "off", checkTimeoutSeconds: 5, maxOutputBytes: 2048, shell: "bash" };
  assert.deepEqual(config(custom), custom);
  assert.deepEqual(config({ tdd: "x", checkTimeoutSeconds: 0, maxOutputBytes: 5, shell: " " }), defaults);
  assert.deepEqual(config(undefined), defaults);
});

test("shipGateProblems names what is wrong with each piece of evidence", () => {
  const check = { command: "run", expect: "ok" };
  const auto = (id, extra) => ({ id, kind: "auto", check, ...extra });
  const passed = { method: "check", passed: true, ts: "2026-01-02T00:00:00Z", command: "run" };
  const { problems, handoffs } = shipGateProblems(
    {
      successCriteria: [
        { kind: "auto" },
        auto("SC1", { evidence: { method: "check", passed: false, matched: true }, redEvidence: { passed: false } }),
        auto("SC2", { evidence: { ...passed, command: "other" }, redEvidence: { passed: true } }),
        auto("SC3", { abandoned: { reason: "later" } }),
      ],
    },
    { tdd: "required" }
  );
  assert.deepEqual(problems, [
    "?: auto criterion has no check",
    "?: tdd is required but there is no failing red evidence (plan.mjs red-check)",
    "SC1: last check run failed (exit ?, expect matched)",
    "SC2: evidence was recorded for a different command than the current check",
    "SC2: tdd is required but there is no failing red evidence (plan.mjs red-check)",
  ]);
  assert.deepEqual(handoffs, ["SC3: abandoned by ?: later"]);
  assert.deepEqual(shipGateProblems(null), { problems: [], warnings: [], handoffs: [] });
});
