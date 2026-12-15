/**
 * #305 / #306: the `state.mjs step` boundary call, the extended transition
 * table as seen through the real CLI, the UserPromptSubmit invocation journal
 * (prompt-hook.mjs) and Stop-hook dropped-step detection (detect-drops.mjs via
 * reconcile-state.mjs --detect-drops).
 *
 * node:test, Node built-ins only. Every test drives the real scripts in a temp
 * `.tiki/` directory.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { readJournalEntries, journalFloor, applyTransition } from "../scripts/state.mjs";
import { parseTikiInvocation, recordInvocation } from "../scripts/prompt-hook.mjs";
import { detectDroppedSteps } from "../scripts/detect-drops.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.resolve(__dirname, "..", "scripts");
const STATE = path.join(SCRIPTS, "state.mjs");
const PROMPT_HOOK = path.join(SCRIPTS, "prompt-hook.mjs");
const RECONCILE = path.join(SCRIPTS, "reconcile-state.mjs");
const HOOKS_JSON = path.resolve(__dirname, "..", "hooks", "hooks.json");

const tmpDirs = [];
function makeTiki() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tiki-step-"));
  tmpDirs.push(root);
  const tiki = path.join(root, ".tiki");
  fs.mkdirSync(path.join(tiki, "plans"), { recursive: true });
  return tiki;
}
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function run(script, args, opts = {}) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", ...opts });
}
function step(tiki, ...args) {
  return run(STATE, ["step", ...args, "--tiki-path", tiki]);
}
function stateOf(tiki) {
  return JSON.parse(fs.readFileSync(path.join(tiki, "state.json"), "utf8"));
}
function entry(tiki, id) {
  return stateOf(tiki).activeWork[id];
}
function journal(tiki) {
  return readJournalEntries(tiki, { all: true });
}
function findings(tiki) {
  const f = path.join(tiki, "insights", "findings.ndjson");
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
function writePlan(tiki, n) {
  fs.writeFileSync(
    path.join(tiki, "plans", `issue-${n}.json`),
    JSON.stringify({ schemaVersion: 1, issue: { number: n, title: "T" }, phases: [] }, null, 2)
  );
}

// ---------------------------------------------------------------------------
// step: journal + transition + plan fields in one call, TIKI-STATE line
// ---------------------------------------------------------------------------

test("step: journals and transitions together and prints a TIKI-STATE line", () => {
  const tiki = makeTiki();
  const r = step(tiki, "issue:42", "GET", "--title", "Alpha");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^TIKI-STATE: issue:42 step=GET outcome=start status=pending \(was new\)$/m);
  const e = entry(tiki, "issue:42");
  assert.equal(e.status, "pending");
  assert.equal(e.pipelineStep, "GET");
  assert.equal(e.issue.title, "Alpha");
  const j = journal(tiki);
  assert.equal(j.length, 1);
  assert.deepEqual(
    { workId: j[0].workId, step: j[0].step, event: j[0].event, title: j[0].title },
    { workId: "issue:42", step: "GET", event: "start", title: "Alpha" }
  );
});

test("step AUDIT --outcome ok marks the plan audited in the same call; status stays planning", () => {
  const tiki = makeTiki();
  writePlan(tiki, 7);
  assert.equal(step(tiki, "issue:7", "PLAN").status, 0);
  const r = step(tiki, "issue:7", "AUDIT", "--outcome", "ok");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /TIKI-STATE: issue:7 step=AUDIT outcome=ok status=planning .* plan=audited/);
  const plan = JSON.parse(fs.readFileSync(path.join(tiki, "plans", "issue-7.json"), "utf8"));
  assert.equal(plan.audited, true);
  assert.ok(plan.auditedAt);
  assert.equal(entry(tiki, "issue:7").pipelineStep, "AUDIT");
});

test("step AUDIT --outcome ok without a plan is rejected and writes nothing", () => {
  const tiki = makeTiki();
  assert.equal(step(tiki, "issue:8", "PLAN").status, 0);
  const before = fs.readFileSync(path.join(tiki, "state.json"), "utf8");
  const r = step(tiki, "issue:8", "AUDIT", "--outcome", "ok");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /TIKI-STATE: REJECTED issue:8/);
  assert.equal(fs.readFileSync(path.join(tiki, "state.json"), "utf8"), before);
});

test("step on an illegal move exits 1 with a STOP instruction, a rejected journal line and a finding", () => {
  const tiki = makeTiki();
  assert.equal(step(tiki, "issue:5", "GET", "--title", "x").status, 0);
  // pending -> shipping is not in the table.
  const r = step(tiki, "issue:5", "SHIP");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^TIKI-STATE: REJECTED issue:5 step=SHIP outcome=start: pending -> shipping/m);
  assert.match(r.stdout, /STOP\. Do not continue this command/);
  assert.equal(entry(tiki, "issue:5").status, "pending", "state untouched");
  const rejected = journal(tiki).filter((e) => e.event === "rejected");
  assert.equal(rejected.length, 1);
  // Rejected lines never count toward the step floor.
  assert.equal(journalFloor(readJournalEntries(tiki), "issue:5").step, "GET");
  const f = findings(tiki);
  assert.equal(f.length, 1);
  assert.equal(f[0].kind, "step-rejected");
});

test("step GET re-run on in-flight work never rewinds it", () => {
  const tiki = makeTiki();
  step(tiki, "issue:9", "GET", "--title", "x");
  step(tiki, "issue:9", "PLAN");
  const r = step(tiki, "issue:9", "GET", "--title", "Renamed");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /unchanged/);
  const e = entry(tiki, "issue:9");
  assert.equal(e.status, "planning");
  assert.equal(e.pipelineStep, "PLAN");
  assert.equal(e.issue.title, "Renamed");
});

test("step fail/pause for work with no entry records an abort line only", () => {
  const tiki = makeTiki();
  const r = step(tiki, "issue:404", "GET", "--outcome", "fail", "--reason", "not found");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /status=none/);
  assert.equal(fs.existsSync(path.join(tiki, "state.json")), false);
  const j = journal(tiki);
  assert.equal(j[0].event, "abort");
  // abort lines are hidden from floor readers, so they can never bootstrap an entry.
  assert.equal(journalFloor(readJournalEntries(tiki), "issue:404"), null);
});

// ---------------------------------------------------------------------------
// #305 SC3: SHIP test failure -> paused + SHIP; a later /tiki:ship completes
// ---------------------------------------------------------------------------

test("#305 SC3: a SHIP test failure ends at paused + SHIP, and a later ship reaches completed", () => {
  const tiki = makeTiki();
  for (const s of ["GET", "REVIEW", "PLAN", "AUDIT", "EXECUTE", "SHIP"]) {
    const r = step(tiki, "issue:50", s, ...(s === "GET" ? ["--title", "Ship me"] : []));
    assert.equal(r.status, 0, `${s}: ${r.stdout}${r.stderr}`);
  }
  // ship.md <pre-ship-tests> "Pause" branch, verbatim shape:
  let r = step(tiki, "issue:50", "SHIP", "--outcome", "pause", "--reason", "pre-ship tests failed");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  let e = entry(tiki, "issue:50");
  assert.equal(e.status, "paused");
  assert.equal(e.pipelineStep, "SHIP");

  // Later /tiki:ship: first step call, then completion.
  r = step(tiki, "issue:50", "SHIP");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(entry(tiki, "issue:50").status, "shipping");
  r = step(tiki, "issue:50", "SHIP", "--outcome", "ok");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  e = entry(tiki, "issue:50");
  assert.equal(e.status, "completed");
  assert.equal(e.pipelineStep, "SHIP");
});

test("#305: an issue that failed at SHIP can still be recorded as shipped", () => {
  const tiki = makeTiki();
  step(tiki, "issue:51", "GET", "--title", "x");
  step(tiki, "issue:51", "EXECUTE");
  step(tiki, "issue:51", "SHIP");
  assert.equal(step(tiki, "issue:51", "SHIP", "--outcome", "fail", "--reason", "push failed").status, 0);
  assert.equal(entry(tiki, "issue:51").status, "failed");
  // failed -> shipping -> completed
  assert.equal(step(tiki, "issue:51", "SHIP").status, 0);
  assert.equal(step(tiki, "issue:51", "SHIP", "--outcome", "ok").status, 0);
  assert.equal(entry(tiki, "issue:51").status, "completed");
  // ...and failed -> completed directly via transition.
  const tiki2 = makeTiki();
  step(tiki2, "issue:52", "GET", "--title", "x");
  step(tiki2, "issue:52", "EXECUTE", "--outcome", "fail");
  const t = run(STATE, ["transition", "issue:52", "--to-status", "completed", "--to-step", "SHIP", "--tiki-path", tiki2]);
  assert.equal(t.status, 0, t.stderr);
});

test("#305: re-plan / re-review back-edges work through step", () => {
  const tiki = makeTiki();
  step(tiki, "issue:60", "GET", "--title", "x");
  step(tiki, "issue:60", "EXECUTE");
  assert.equal(step(tiki, "issue:60", "PLAN").status, 0, "executing -> planning");
  assert.equal(entry(tiki, "issue:60").status, "planning");
  assert.equal(step(tiki, "issue:60", "REVIEW").status, 0, "planning -> reviewing");
  step(tiki, "issue:60", "EXECUTE");
  assert.equal(step(tiki, "issue:60", "REVIEW").status, 0, "executing -> reviewing");
  assert.equal(entry(tiki, "issue:60").status, "reviewing");
});

test("#305: completed reopens only with --reopen", () => {
  const tiki = makeTiki();
  step(tiki, "issue:70", "GET", "--title", "x");
  step(tiki, "issue:70", "EXECUTE");
  step(tiki, "issue:70", "SHIP");
  step(tiki, "issue:70", "SHIP", "--outcome", "ok");
  let r = step(tiki, "issue:70", "GET");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /--reopen/);
  assert.equal(entry(tiki, "issue:70").status, "completed");
  // Raw transition without the flag is refused too.
  r = run(STATE, ["transition", "issue:70", "--to-status", "pending", "--to-step", "GET", "--tiki-path", tiki]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--reopen/);
  r = step(tiki, "issue:70", "EXECUTE", "--reopen");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(entry(tiki, "issue:70").status, "executing");
});

test("#305: applyTransition validates step against status", () => {
  const tiki = makeTiki();
  step(tiki, "issue:80", "PLAN");
  // The old audit PASS line: executing + AUDIT.
  const r = run(STATE, ["transition", "issue:80", "--to-status", "executing", "--to-step", "AUDIT", "--tiki-path", tiki]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /contradicts step AUDIT/);
  // In-process too: no --to-step, existing step PLAN, status shipping.
  const state = stateOf(tiki);
  const code = process.exitCode;
  const origExit = process.exit;
  let exited = null;
  process.exit = (c) => {
    exited = c;
    throw new Error("exit");
  };
  const origErr = process.stderr.write.bind(process.stderr);
  process.stderr.write = () => true;
  try {
    assert.throws(() =>
      applyTransition(state, { workId: "issue:80", toStatus: "executing", toStep: "PLAN", issue: null, release: null })
    );
  } finally {
    process.exit = origExit;
    process.stderr.write = origErr;
    process.exitCode = code;
  }
  assert.equal(exited, 1);
});

// ---------------------------------------------------------------------------
// #306 SC2: the prompt hook journals every /tiki:* invocation
// ---------------------------------------------------------------------------

test("parseTikiInvocation maps commands to work ids", () => {
  assert.deepEqual(parseTikiInvocation("/tiki:audit 42"), { command: "audit", args: "42", workId: "issue:42" });
  assert.deepEqual(parseTikiInvocation("  /tiki:ship #7 --force"), {
    command: "ship",
    args: "#7 --force",
    workId: "issue:7",
  });
  assert.deepEqual(parseTikiInvocation("/tiki:release v1.2"), {
    command: "release",
    args: "v1.2",
    workId: "release:v1.2",
  });
  assert.deepEqual(parseTikiInvocation("/tiki:version"), { command: "version" });
  assert.equal(parseTikiInvocation("please run /tiki:audit 42"), null);
  assert.equal(parseTikiInvocation("hello"), null);
});

test("#306 SC2: the prompt hook journals /tiki:* invocations from a fake payload, silently, exit 0", () => {
  const tiki = makeTiki();
  const root = path.dirname(tiki);
  const commands = ["/tiki:get 42", "/tiki:review 42", "/tiki:plan 42", "/tiki:audit 42", "/tiki:execute 42",
    "/tiki:ship 42", "/tiki:yolo 43", "/tiki:release v1.2", "/tiki:research tauri-ipc", "/tiki:version"];
  for (const prompt of commands) {
    const payload = {
      session_id: "sess-1",
      transcript_path: path.join(root, "t.jsonl"),
      cwd: root,
      hook_event_name: "UserPromptSubmit",
      prompt,
    };
    const r = run(PROMPT_HOOK, ["--tiki-path", tiki], { input: JSON.stringify(payload) });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "", "UserPromptSubmit stdout is injected into context: must stay empty");
  }
  // A non-tiki prompt and garbage input are ignored without error.
  assert.equal(run(PROMPT_HOOK, ["--tiki-path", tiki], { input: JSON.stringify({ prompt: "fix the bug" }) }).status, 0);
  assert.equal(run(PROMPT_HOOK, ["--tiki-path", tiki], { input: "not json" }).status, 0);

  const inv = journal(tiki).filter((e) => e.event === "invoked");
  assert.equal(inv.length, commands.length, "one invoked line per /tiki:* prompt");
  assert.deepEqual(
    inv.map((e) => `${e.command}:${e.workId || "-"}`),
    ["get:issue:42", "review:issue:42", "plan:issue:42", "audit:issue:42", "execute:issue:42",
      "ship:issue:42", "yolo:issue:43", "release:release:v1.2", "research:-", "version:-"]
  );
  assert.ok(inv.every((e) => e.sessionId === "sess-1" && !("step" in e)));
  // Invocation lines are invisible to the step-floor / bootstrap readers.
  assert.equal(readJournalEntries(tiki).length, 0);
  assert.equal(journalFloor(readJournalEntries(tiki), "issue:42"), null);
});

test("recordInvocation returns null for non-tiki prompts", () => {
  const tiki = makeTiki();
  assert.equal(recordInvocation(tiki, { prompt: "hi" }), null);
  assert.equal(fs.existsSync(path.join(tiki, "journal.ndjson")), false);
});

// ---------------------------------------------------------------------------
// #306 SC3: a turn that invokes /tiki:audit 42 without a step call -> finding
// ---------------------------------------------------------------------------

function writeJournal(tiki, lines) {
  fs.writeFileSync(path.join(tiki, "journal.ndjson"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

test("#306 SC3 (fixture): /tiki:audit 42 with no step call produces a dropped-step finding", () => {
  const tiki = makeTiki();
  const now = Date.parse("2026-12-15T12:00:00.000Z");
  writeJournal(tiki, [
    { ts: "2026-12-15T11:50:00.000Z", event: "invoked", command: "audit", args: "42", workId: "issue:42", sessionId: "s1" },
  ]);
  const out = detectDroppedSteps(tiki, { sessionId: "s1", now });
  assert.equal(out.length, 1);
  const f = findings(tiki);
  assert.equal(f.length, 1);
  assert.equal(f[0].kind, "dropped-step");
  assert.equal(f[0].command, "audit");
  assert.equal(f[0].workId, "issue:42");
  assert.deepEqual(f[0].expected, ["AUDIT"]);
  // Judged once: a second Stop in the same session adds nothing.
  assert.equal(detectDroppedSteps(tiki, { sessionId: "s1", now: now + 1000 }).length, 0);
  assert.equal(findings(tiki).length, 1);
});

test("#306 SC3 (fixture): the same turn WITH a step call produces no finding", () => {
  const tiki = makeTiki();
  const now = Date.parse("2026-12-15T12:00:00.000Z");
  writeJournal(tiki, [
    { ts: "2026-12-15T11:50:00.000Z", event: "invoked", command: "audit", args: "42", workId: "issue:42", sessionId: "s1" },
    { ts: "2026-12-15T11:50:05.000Z", workId: "issue:42", step: "AUDIT", event: "start" },
    { ts: "2026-12-15T11:51:00.000Z", workId: "issue:42", step: "AUDIT", event: "ok" },
  ]);
  assert.equal(detectDroppedSteps(tiki, { sessionId: "s1", now }).length, 0);
  assert.equal(findings(tiki).length, 0);
});

test("detector: a step for a different issue, an older step line, or the wrong step does not count", () => {
  const tiki = makeTiki();
  const now = Date.parse("2026-12-15T12:00:00.000Z");
  writeJournal(tiki, [
    { ts: "2026-12-15T11:00:00.000Z", workId: "issue:42", step: "AUDIT", event: "start" }, // before the invocation
    { ts: "2026-12-15T11:50:00.000Z", event: "invoked", command: "audit", args: "42", workId: "issue:42", sessionId: "s1" },
    { ts: "2026-12-15T11:50:05.000Z", workId: "issue:43", step: "AUDIT", event: "start" }, // other issue
    { ts: "2026-12-15T11:50:06.000Z", workId: "issue:42", step: "PLAN", event: "start" }, // wrong step
  ]);
  assert.equal(detectDroppedSteps(tiki, { sessionId: "s1", now }).length, 1);
});

test("detector: another session's in-flight invocation is not judged", () => {
  const tiki = makeTiki();
  const now = Date.parse("2026-12-15T12:00:00.000Z");
  writeJournal(tiki, [
    { ts: "2026-12-15T11:59:00.000Z", event: "invoked", command: "execute", args: "9", workId: "issue:9", sessionId: "other" },
  ]);
  assert.equal(detectDroppedSteps(tiki, { sessionId: "s1", now }).length, 0);
});

test("#306 SC3 end-to-end: prompt hook + Stop hook (reconcile --detect-drops) records the drop before reconciling", () => {
  const tiki = makeTiki();
  const root = path.dirname(tiki);
  const hookIn = (event, extra = {}) =>
    JSON.stringify({ session_id: "e2e", cwd: root, hook_event_name: event, ...extra });

  // Turn 1: /tiki:audit 42, model does the work but never calls step.
  assert.equal(run(PROMPT_HOOK, ["--tiki-path", tiki], { input: hookIn("UserPromptSubmit", { prompt: "/tiki:audit 42" }) }).status, 0);
  // A SubagentStop mid-turn must not judge anything.
  assert.equal(run(RECONCILE, ["--quiet", "--tiki-path", tiki], { input: hookIn("SubagentStop") }).status, 0);
  assert.equal(findings(tiki).length, 0);
  const stop = run(RECONCILE, ["--quiet", "--detect-drops", "--tiki-path", tiki], { input: hookIn("Stop") });
  assert.equal(stop.status, 0, stop.stderr);
  let f = findings(tiki);
  assert.equal(f.length, 1);
  assert.equal(f[0].kind, "dropped-step");
  assert.equal(f[0].workId, "issue:42");

  // Turn 2: /tiki:plan 42 with its step call -> no new finding.
  assert.equal(run(PROMPT_HOOK, ["--tiki-path", tiki], { input: hookIn("UserPromptSubmit", { prompt: "/tiki:plan 42" }) }).status, 0);
  assert.equal(step(tiki, "issue:42", "PLAN").status, 0);
  assert.equal(run(RECONCILE, ["--quiet", "--detect-drops", "--tiki-path", tiki], { input: hookIn("Stop") }).status, 0);
  f = findings(tiki);
  assert.equal(f.length, 1, "no new finding when the step call was made");

  // The findings summary (surfaced by /tiki:version) reports it.
  const summary = run(STATE, ["findings", "--tiki-path", tiki]);
  assert.equal(summary.status, 0);
  assert.match(summary.stdout, /Findings: 1 total/);
  assert.match(summary.stdout, /dropped-step: 1/);
  assert.match(summary.stdout, /\/tiki:audit AUDIT: 1/);
});

test("state.mjs findings on an empty log exits 0 with a clear message", () => {
  const tiki = makeTiki();
  const r = run(STATE, ["findings", "--tiki-path", tiki]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /No findings recorded/);
  const j = run(STATE, ["findings", "--json", "--tiki-path", tiki]);
  assert.equal(JSON.parse(j.stdout).total, 0);
});

// ---------------------------------------------------------------------------
// Hook wiring: plugin manifest, /tiki:version surfacing
// ---------------------------------------------------------------------------

test("plugin hooks.json wires UserPromptSubmit -> prompt-hook.mjs and Stop -> --detect-drops (not SubagentStop)", () => {
  const cfg = JSON.parse(fs.readFileSync(HOOKS_JSON, "utf8"));
  const cmds = (ev) => (cfg.hooks[ev] || []).flatMap((g) => g.hooks || []).map((h) => h.command);
  assert.ok(cmds("UserPromptSubmit").some((c) => /\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/prompt-hook\.mjs/.test(c)));
  assert.ok(cmds("Stop").some((c) => /reconcile-state\.mjs.*--detect-drops/.test(c)));
  assert.ok(cmds("SubagentStop").every((c) => !/--detect-drops/.test(c)));
  assert.ok(fs.existsSync(path.join(SCRIPTS, "prompt-hook.mjs")));
  assert.ok(fs.existsSync(path.join(SCRIPTS, "detect-drops.mjs")));
});

test("/tiki:version surfaces the findings log", () => {
  const version = fs.readFileSync(path.resolve(__dirname, "..", "commands", "version.md"), "utf8");
  assert.match(version, /node \.claude\/tiki\/scripts\/state\.mjs findings/);
});
