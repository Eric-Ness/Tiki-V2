/** plan.mjs: argument validation, the embedded schema validator and check-runner failures. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fakeSpawn, project, run, tmpDir, write } from "./helpers.mjs";
import { runCheck, validatePlan } from "../scripts/plan.mjs";

const planFor = (number, extra = {}) => ({
  schemaVersion: 1,
  issue: { number, title: `Issue ${number}` },
  createdAt: "2026-01-01T00:00:00Z",
  phases: [{ number: 1, title: "Do it", status: "pending", content: "x" }],
  ...extra,
});

function planned(plan, files = {}) {
  const p = project({ ...(plan ? { "plans/issue-1.json": plan } : {}), ...files });
  p.run = (args, opts) => run("plan.mjs", [...args, "--tiki-path", p.tiki], { cwd: p.root, ...opts });
  p.plan = () => p.json("plans/issue-1.json");
  return p;
}

const criterion = (id, extra = {}) => ({ id, description: "d", ...extra });
const auto = (id, command, expect) => criterion(id, { kind: "auto", check: { command, expect } });

test("bad arguments exit non-zero with a reason and leave the plan alone", () => {
  const p = planned(planFor(1, { successCriteria: [criterion("SC1")] }));
  const before = fs.readFileSync(p.file("plans/issue-1.json"), "utf-8");
  for (const [args, message] of [
    [[], /unknown subcommand ''/],
    [["nope"], /unknown subcommand 'nope'/],
    [["phase", "x"], /missing\/invalid <issue> \(got 'x'\)/],
    [["phase", "1", "--status", "completed"], /phase requires --number <int>/],
    [["phase", "1", "--number", "1"], /phase requires --status/],
    [["verify-manual", "1"], /verify-manual requires a criterion id like SC2 \(got ''\)/],
    [["verify-manual", "1", "SC9", "--by", "me"], /no success criterion SC9/],
    [["abandon", "1"], /abandon requires a criterion id like SC2 \(got ''\)/],
    [["abandon", "1", "SC9"], /no success criterion SC9/],
    [["unlock", "1"], /unlock requires --file/],
    [["unlock", "1", "--file", "a.js", "--reason", "r"], /a\.js is not locked for issue 1 \(locked: none\)/],
    [["ship-check", "7"], /no plan for issue 7/],
    [["write", "1"], /write requires --json/],
    [["write", "1", "--json", "missing.json"], /--json file not found/],
  ]) {
    const r = p.run(args);
    assert.equal(r.code, 1, `${args.join(" ")}: ${r.err}`);
    assert.match(r.err, message);
  }
  assert.equal(fs.readFileSync(p.file("plans/issue-1.json"), "utf-8"), before);
});

test("write rejects input that is not a plan object", () => {
  const p = planned(null);
  for (const [input, message] of [
    ["{oops", /not valid JSON/],
    ["[]", /must be a plan object/],
    ["null", /must be a plan object/],
  ]) {
    const r = p.run(["write", "1", "--json", "-"], { input });
    assert.equal(r.code, 1);
    assert.match(r.err, message);
  }
  const unreadable = p.run(["write", "1", "--json", "-"], { faults: { fs: [{ fn: "readFileSync", match: "^0$" }] } });
  assert.equal(unreadable.code, 2);
  assert.match(unreadable.err, /failed to read the plan from stdin: EIO/);
  assert.equal(fs.existsSync(p.file("plans")), false);
});

test("a failed plan write is exit 2, keeps the old plan and leaves no temp file", () => {
  for (const extraFault of [[], [{ fn: "unlinkSync", match: "issue-1" }]]) {
    const p = planned(planFor(1));
    const faults = { fs: [{ fn: "renameSync", match: "issue-1" }, ...extraFault] };
    const r = p.run(["phase", "1", "--number", "1", "--status", "completed"], { faults });
    assert.equal(r.code, 2);
    assert.match(r.err, /failed to write .*issue-1\.json: EIO/);
    assert.equal(p.plan().phases[0].status, "pending");
    if (!extraFault.length) assert.deepEqual(fs.readdirSync(p.file("plans")), ["issue-1.json"]);
  }
});

test("archive reports a folder it cannot create as exit 2", () => {
  const p = planned(planFor(1), { "plans/archive": "a file" });
  const r = p.run(["archive", "1"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /failed to archive plan issue-1/);
  assert.equal(fs.existsSync(p.file("plans/issue-1.json")), true);
});

test("--dry-run prints the result but writes nothing", () => {
  const p = planned(planFor(1, { successCriteria: [criterion("SC1", { kind: "manual" })], lockedFiles: ["a.test.js"] }));
  const before = fs.readFileSync(p.file("plans/issue-1.json"), "utf-8");
  for (const [args, key, value] of [
    [["phase", "1", "--number", "1", "--status", "completed"], "status", "completed"],
    [["audited", "1"], "audited", true],
    [["verify-manual", "1", "SC1", "--by", "me"], "verified", true],
    [["unlock", "1", "--file", ".\\a.test.js", "--reason", "r"], "unlocked", "a.test.js"],
  ]) {
    const r = p.run([...args, "--dry-run"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out)[key], value);
  }
  assert.equal(fs.readFileSync(p.file("plans/issue-1.json"), "utf-8"), before);
});

test("plans without criteria, phases or locks are handled as empty", () => {
  const p = planned({ schemaVersion: 1, issue: { number: 1, title: "t" }, createdAt: "2026-01-01T00:00:00Z" });
  const audit = JSON.parse(p.run(["audit-check", "1"]).out);
  assert.deepEqual([audit.ok, audit.auto, audit.manual], [true, [], []]);
  const verify = JSON.parse(p.run(["verify-criteria", "1", "--run"]).out);
  assert.deepEqual([verify.total, verify.ran], [0, []]);
  const phase = p.run(["phase", "1", "--number", "1", "--status", "completed"]);
  assert.match(phase.err, /has no phase number 1/);
  for (const sub of ["verify-manual", "abandon"]) {
    assert.match(p.run([sub, "1", "SC1", "--by", "me"]).err, /has no success criterion SC1/);
  }
  const red = p.run(["red-check", "1"]);
  assert.equal(red.code, 0, red.err);
  const result = JSON.parse(red.out);
  assert.deepEqual(result.lockedFiles, []);
  assert.match(result.warnings[0], /no auto criteria/);
  assert.deepEqual(p.plan().tddWarnings, result.warnings);
});

test("red-check locks nothing for a test-first phase that lists no files", () => {
  const p = planned(planFor(1, { phases: [{ number: 1, title: "t", status: "pending", content: "", testFirst: true }] }));
  const r = p.run(["red-check", "1"]);
  assert.equal(r.code, 0, r.err);
  assert.equal("lockedFiles" in p.plan(), false);
});

test("verify-criteria --run uses the configured shell and reports one that does not exist", () => {
  const shell = path.join(tmpDir(), "no-such-shell");
  const p = planned(planFor(1, { successCriteria: [auto("SC1", "node --version", "v")] }), {
    "config.json": { workflow: { verification: { shell } } },
  });
  const r = p.run(["verify-criteria", "1", "--run"]);
  assert.equal(r.code, 1);
  const { evidence, verified } = p.plan().successCriteria[0];
  assert.equal(verified, false);
  assert.equal(evidence.exitCode, -1);
  assert.match(evidence.tail, /check did not run: .*ENOENT/);
});

test("outside Windows, and without Git Bash, checks use the platform's default shell", () => {
  const criteria = { successCriteria: [auto("SC1", "node --version", "/^v\\d+/")] };
  const other = process.platform === "win32" ? "linux" : "win32";
  const p = planned(planFor(1, criteria));
  // The checks themselves run in an unpatched child, so only the shell choice changes.
  const faults = { platform: other, fs: [] };
  const r = p.run(["verify-criteria", "1", "--run"], { faults, env: { CLAUDE_CODE_GIT_BASH_PATH: "" } });
  assert.equal(r.code, 0, r.err);
  assert.equal(p.plan().successCriteria[0].verified, true);
});

test("on Windows, checks use the Git Bash that Claude Code is set to use", () => {
  const criteria = { successCriteria: [auto("SC1", "node --version", "/^v\\d+/")] };
  const p = planned(planFor(1, criteria));
  const env = process.platform === "win32" ? {} : { CLAUDE_CODE_GIT_BASH_PATH: "/bin/sh" };
  const r = p.run(["verify-criteria", "1", "--run"], { faults: { platform: "win32" }, env });
  assert.equal(r.code, 0, r.err);
  assert.equal(p.plan().successCriteria[0].verified, true);
});

const runOptions = (cwd) => ({ cwd, timeoutSeconds: 20, maxOutputBytes: 4096 });

test("runCheck fails the check when its supervisor cannot start", (t) => {
  const real = process.execPath;
  process.execPath = path.join(tmpDir(), "no-node");
  t.after(() => (process.execPath = real));
  const ev = runCheck({ command: "node --version", expect: "v" }, runOptions(tmpDir()));
  assert.equal(ev.passed, false);
  assert.equal(ev.exitCode, -1);
  assert.match(ev.tail, /check did not run: .*ENOENT/);
});

test("runCheck reports a supervisor that dies without a result", (t) => {
  const results = [
    { stdout: "", stderr: "boom" },
    { stdout: "", stderr: "" },
    { stdout: "", stderr: "", error: Object.assign(new Error("slow"), { code: "ETIMEDOUT" }) },
  ];
  fakeSpawn(t, () => results.shift());
  const check = { command: "x", expect: "y", timeoutSeconds: 3 };
  assert.match(runCheck(check, runOptions(".")).tail, /check did not run: boom\]/);
  assert.match(runCheck(check, runOptions(".")).tail, /check did not run: check supervisor failed\]/);
  const slow = runCheck(check, runOptions("."));
  assert.equal(slow.timedOut, true);
  assert.match(slow.tail, /check timed out after 3s/);
});

// The validator covers the JSON Schema keywords plan.schema.json may use.
test("validatePlan reports each violated keyword with its location", () => {
  const cases = [
    [{ type: "number" }, "x", ["/: must be number"]],
    [{ type: "number" }, 1.5, []],
    [{ type: "null" }, 0, ["/: must be null"]],
    [{ type: "null" }, null, []],
    [{ type: "made-up" }, 1, []],
    [{ const: 1 }, 2, ["/: must equal 1"]],
    [{ enum: ["a", "b"] }, "c", ["/: must be one of a, b"]],
    [{ minimum: 3 }, 2, ["/: must be >= 3"]],
    [{ minLength: 2 }, "a", ["/: must not be shorter than 2"]],
    [{ pattern: "^a$" }, "b", ["/: must match ^a$"]],
    [{ format: "uri" }, "not a uri", ["/: must be a uri"]],
    [{ format: "uri" }, "https://example.com", []],
    [{ format: "date-time" }, "2026-13-45T00:00:00Z", ["/: must be a date-time"]],
    [{ format: "email" }, "anything", []],
    [{ minItems: 1 }, [], ["/: must have at least 1 item(s)"]],
    [{ items: { type: "string" } }, [1], ["/0: must be string"]],
    [{ required: ["a"] }, {}, ["/: missing required property 'a'"]],
    [{ additionalProperties: false }, { z: 1 }, ["/: unknown property 'z'"]],
    [{ additionalProperties: { type: "string" } }, { z: 1 }, ["/z: must be string"]],
    [{ additionalProperties: true }, { z: 1 }, []],
    [{ properties: { a: true } }, { a: 1 }, []],
    [{ $ref: "#/$defs/s", $defs: { s: { type: "string" } } }, 1, ["/: must be string"]],
    [{ $ref: "#/$defs/none/deeper" }, 1, ["/: unresolvable $ref #/$defs/none/deeper"]],
    [{ $ref: "other.json" }, 1, ["/: unresolvable $ref other.json"]],
    [{ properties: { a: { $ref: "#/nope" } } }, { a: 1 }, ["/a: unresolvable $ref #/nope"]],
  ];
  for (const [schema, value, expected] of cases) {
    assert.deepEqual(validatePlan(value, schema), expected, JSON.stringify([schema, value]));
  }
});

test("write reads the plan from a file and refuses one for another issue", () => {
  const p = planned(null);
  const file = write(path.join(p.root, "plan.json"), planFor(2));
  assert.match(p.run(["write", "1", "--json", file]).err, /plan\.issue\.number \(2\) does not match <issue> 1/);
  assert.equal(p.run(["write", "2", "--json", file]).code, 0);
  assert.equal(p.json("plans/issue-2.json").issue.number, 2);
});
