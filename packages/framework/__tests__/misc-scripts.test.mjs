/** init, update, legacy-files, mark-audited, migrate, invariants and install: errors and odd input. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { failFs, fakeSpawn, onPlatform, project, readJson, run, SCRIPTS, tmpDir, write } from "./helpers.mjs";
import { ensureReconcilerHook } from "../install.js";
import { formatLegacyReport, legacyCommandFiles, pruneLegacyCommands } from "../scripts/legacy-files.mjs";
import { checkInvariants, loadSnapshot } from "../scripts/invariants.mjs";
import { compareVersions, defaultRun, findPlugin, summaryLine, updateFramework } from "../scripts/update-framework.mjs";

const FRAMEWORK = path.resolve(SCRIPTS, "..");

test("importing a script never runs its command line", () => {
  const files = fs.readdirSync(SCRIPTS).filter((f) => f.endsWith(".mjs") && !["bootstrap-scripts.mjs", "migrate-stale-artifacts.mjs"].includes(f));
  const targets = [...files.map((f) => path.join(SCRIPTS, f)), path.join(FRAMEWORK, "install.js"), path.join(FRAMEWORK, "evals/run-evals.mjs"), path.resolve(FRAMEWORK, "../../scripts/check-release-readiness.mjs")];
  const code = `for (const u of ${JSON.stringify(targets.map((f) => pathToFileURL(f).href))}) await import(u); console.log("imported");`;
  for (const extra of [[], ["no-such-file"]]) {
    const cwd = tmpDir();
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, ...extra], { cwd, encoding: "utf-8", input: "" });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, "imported\n", ""]);
    assert.deepEqual(fs.readdirSync(cwd), []);
  }
});

// --- init-project ----------------------------------------------------------

const PLUGIN_VERSION = readJson(path.join(FRAMEWORK, ".claude-plugin/plugin.json")).version;
const NO_VERSION = { fs: [{ fn: "readFileSync", match: "plugin\\.json$" }] };

test("init CLI rejects bad arguments and reports I/O failures", () => {
  const dir = tmpDir();
  for (const [args, code, message] of [
    [["--force"], 1, /unknown option --force/],
    [["--project", path.join(dir, "nope")], 1, /not a directory/],
    [["--project", write(path.join(dir, "file"), "x")], 1, /not a directory/],
  ]) {
    const r = run("init-project.mjs", args, { cwd: dir });
    assert.equal(r.code, code);
    assert.match(r.err, message);
  }
  write(path.join(dir, ".tiki"), "a file");
  const broken = run("init-project.mjs", [], { cwd: dir });
  assert.equal(broken.code, 2);
  assert.match(broken.err, /init-project\.mjs: /);
});

test("init CLI initializes the current folder, reports JSON and says when git is unusable", () => {
  const dir = tmpDir();
  write(path.join(dir, ".gitignore"), "node_modules\n");
  const noNewline = tmpDir();
  write(path.join(noNewline, ".gitignore"), "node_modules");
  run("init-project.mjs", ["--project", noNewline]);
  assert.match(fs.readFileSync(path.join(noNewline, ".gitignore"), "utf-8"), /^node_modules\n\n# Tiki/);
  const faults = { spawn: [{ match: "^git ", status: null, stdout: null, error: "ENOENT" }] };
  const r = run("init-project.mjs", ["ignored", "--json"], { cwd: dir, faults });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`^TIKI-INIT: initialized .* version=${PLUGIN_VERSION} git=no\\n`));
  assert.match(r.out, /WARNING: not a git repository/);
  const report = JSON.parse(r.out.slice(r.out.indexOf("{")));
  assert.equal(report.items.gitignore, "updated");
  assert.match(fs.readFileSync(path.join(dir, ".gitignore"), "utf-8"), /^node_modules\n\n# Tiki/);
});

test("init stamps the delivered scripts' version over an older one, and reads origin", () => {
  const dir = tmpDir();
  write(path.join(dir, ".claude/tiki/scripts/.version"), "9.8.7\n");
  write(path.join(dir, ".tiki/.framework-version"), "1.0.0");
  const faults = {
    spawn: [
      { match: "rev-parse", stdout: "true\n" },
      { match: "ls-files", status: 0 },
      { match: "remote", stdout: "https://example.com/r.git\n" },
    ],
  };
  const r = run("init-project.mjs", ["--project", dir, "--json"], { faults });
  const report = JSON.parse(r.out.slice(r.out.indexOf("{")));
  assert.match(r.out, /git=yes/);
  assert.equal(report.items.frameworkVersion, "updated");
  assert.equal(report.origin, "https://example.com/r.git");
  assert.equal(fs.readFileSync(path.join(dir, ".tiki/.framework-version"), "utf-8"), "9.8.7\n");
});

test("init without any known framework version keeps the project's own stamp", () => {
  const dir = tmpDir();
  const init = () => run("init-project.mjs", ["--project", dir, "--dry-run"], { faults: NO_VERSION }).out;
  assert.match(init(), /frameworkVersion=unknown .*version=unknown/);
  assert.deepEqual(fs.readdirSync(dir), []);
  write(path.join(dir, ".tiki/.framework-version"), "1.0.0");
  write(path.join(dir, ".claude/tiki/scripts/.version"), "  ");
  assert.match(init(), /frameworkVersion=present .*version=1\.0\.0/);
});

test("init falls back to the project's own plugin.json", () => {
  const dir = tmpDir();
  write(path.join(dir, "packages/framework/.claude-plugin/plugin.json"), { version: "3.2.1" });
  const own = path.basename(dir);
  const faults = { fs: [{ fn: "readFileSync", match: `^(?!.*${own}).*plugin\\.json$`, returns: '{"version":7}' }] };
  assert.match(run("init-project.mjs", ["--project", dir, "--dry-run"], { faults }).out, /version=3\.2\.1/);
});

// --- legacy-files and install ----------------------------------------------

test("legacy command files: folders, unreadable and undeletable files are left alone", (t) => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, "state.md"));
  for (const f of ["pause.md", "verify.md", "resume.md", "notes.txt"]) write(path.join(dir, f), "x");
  failFs(t, "lstatSync", /verify\.md$/);
  failFs(t, "unlinkSync", /resume\.md$/, "EBUSY");
  assert.deepEqual(legacyCommandFiles(dir), ["pause.md", "resume.md"]);
  assert.deepEqual(pruneLegacyCommands(dir), ["pause.md"]);
  assert.equal(fs.existsSync(path.join(dir, "resume.md")), true);
});

test("legacy-files CLI always exits 0, even when it cannot look", () => {
  const dir = tmpDir();
  write(path.join(dir, ".claude/commands/tiki/state.md"), "x");
  const found = run("legacy-files.mjs", ["--project", dir]);
  assert.match(found.out, /1 legacy Tiki v1 command file\(s\)[\s\S]*\.claude\/commands\/tiki\/state\.md/);
  const json = run("legacy-files.mjs", ["--json", "--project"], { cwd: dir });
  assert.deepEqual(JSON.parse(json.out).legacyCommandFiles, [".claude/commands/tiki/state.md"]);
  const broken = run("legacy-files.mjs", [], { faults: { cwd: true } });
  assert.deepEqual([broken.code, broken.out], [0, ""]);
  assert.match(broken.err, /tiki legacy-files: ENOENT/);
  assert.deepEqual(formatLegacyReport({ legacyCommandFiles: [], orphanedStateView: false }), ["No Tiki v1 leftovers found."]);
});

test("ensureReconcilerHook replaces unusable settings and keeps foreign hook groups", () => {
  const file = path.join(tmpDir(), ".claude/settings.json");
  for (const [before, kept] of [
    ["{oops", 0],
    ["null", 0],
    ['"text"', 0],
    [{ hooks: "x" }, 0],
    [{ hooks: { Stop: [null, { matcher: "odd" }, { hooks: [null, { command: 7 }, { command: "mine" }] }] } }, 3],
  ]) {
    write(file, before);
    ensureReconcilerHook(file);
    const { hooks } = readJson(file);
    assert.equal(hooks.Stop.length, kept + 1);
    assert.match(hooks.Stop.at(-1).hooks[0].command, /reconcile-state\.mjs --quiet --detect-drops/);
    assert.equal(hooks.PreToolUse.length, 1);
  }
});

test("install CLI installs into the current folder and fails loudly without its sources", () => {
  const dir = tmpDir();
  write(path.join(dir, ".tiki/state/current.json"), "{}");
  const r = run(path.join(FRAMEWORK, "install.js"), [], { cwd: dir });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Available commands:\n(.*\n)* {2}\/tiki:get\n/);
  assert.match(r.out, /Warning: \.tiki\/state\/current\.json is an orphaned/);
  assert.equal(fs.existsSync(path.join(dir, ".claude/commands/tiki/get.md")), true);

  const empty = tmpDir();
  const faults = { fs: [{ fn: "existsSync", match: "commands$", returns: false }] };
  const broken = run(path.join(FRAMEWORK, "install.js"), [], { cwd: empty, faults });
  assert.equal(broken.code, 1);
  assert.match(broken.err, /Error: source directory not found/);
  assert.deepEqual(fs.readdirSync(empty), []);
});

// --- mark-audited ----------------------------------------------------------

test("mark-audited validates its argument and marks the plan", () => {
  const p = project({ "plans/issue-1.json": { schemaVersion: 1, issue: { number: 1, title: "t" }, createdAt: "2026-01-01T00:00:00Z", phases: [{ number: 1, title: "t", status: "pending", content: "" }] } });
  const bad = run("mark-audited.mjs", ["x"]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /missing\/invalid <issue-number> \(got 'x'\)/);
  const dry = run("mark-audited.mjs", ["1", "--tiki-path", p.tiki, "--dry-run"]);
  assert.equal(JSON.parse(dry.out).audited, true);
  assert.equal(p.json("plans/issue-1.json").audited, undefined);
  assert.equal(run("mark-audited.mjs", ["1", "--tiki-path", p.tiki]).code, 0);
  assert.equal(p.json("plans/issue-1.json").audited, true);
});

// --- migrate-stale-artifacts -----------------------------------------------

const migrate = (p, args = [], opts = {}) => run("migrate-stale-artifacts.mjs", [...args, "--tiki-path", p.tiki], opts);
const NO_GH = { spawn: [{ match: "^(gh|git) ", status: 1, stderr: "not logged in\n" }] };

test("migrate exits with a reason on input it cannot use", () => {
  const missing = run("migrate-stale-artifacts.mjs", ["--tiki-path", path.join(tmpDir(), "nope")]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /\.tiki not found/);
  const corrupt = migrate(project({ "state.json": "{oops" }), [], { faults: NO_GH });
  assert.equal(corrupt.code, 2);
  assert.match(corrupt.err, /cannot parse state\.json/);
  const p = project({ "list.json": {} });
  const list = migrate(p, ["--closed-issues-file", p.file("list.json")]);
  assert.equal(list.code, 1);
  assert.match(list.err, /must be a JSON array/);
  const gh = migrate(p, [], { faults: { spawn: [{ match: "^gh ", stdout: "{oops" }] } });
  assert.equal(gh.code, 2);
  assert.match(gh.err, /cannot parse gh issue list output/);
});

test("migrate without gh uses history only, and says so", () => {
  const plans = { "plans/issue-1.json": { phases: [] }, "plans/issue-2.json": { phases: [] } };
  const p = project({ "state.json": { history: { recentIssues: [1, null, { number: "x" }], recentReleases: [{ version: "v1", issues: ["x"] }, {}] } }, ...plans });
  const r = migrate(p, ["extra", "--dry-run"], { faults: NO_GH });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /WARN gh issue list failed \(not logged in\)/);
  assert.match(r.out, /archive-plan: plans\/issue-1\.json -> plans\/archive\/issue-1\.json/);
  assert.match(r.out, /skip: plan issue-2: not in history/);
  const offline = migrate(project(), [], { faults: { spawn: [{ match: "^gh ", status: null, error: "ENOENT" }] } });
  assert.match(offline.err, /gh issue list failed \(ENOENT\)/);
  assert.match(offline.out, /nothing to migrate/);
});

test("migrate reads closed issues from gh or a file, and rebuilds ghost defs without dates", () => {
  const p = project({
    "state.json": { history: { recentReleases: [{ version: "v1" }, { version: "v2", issues: [7], completedAt: "2026-01-01T00:00:00Z" }] } },
    "plans/issue-3.json": {},
    "releases/v2-changelog.md": "",
    "releases/v3-changelog.md": "/issues/8 /issues/7 /issues/8",
  });
  const stdout = JSON.stringify([{ number: 7, title: "Seven" }, { number: 3 }, { number: "x" }]);
  const faults = { spawn: [{ match: "^gh ", stdout }, { match: "^git .* v3$", stdout: "2026-02-02T00:00:00Z\n" }, { match: "^git ", status: 128 }] };
  const r = migrate(p, [], { faults });
  assert.equal(r.code, 0, r.err);
  const def = (v) => p.json(`releases/archive/${v}.json`);
  assert.deepEqual(def("v1").issues, []);
  assert.ok(Date.now() - Date.parse(def("v1").createdAt) < 60_000);
  assert.equal(def("v2").createdAt, "2026-01-01T00:00:00Z");
  assert.deepEqual(def("v2").issues, [{ number: 7, title: "Seven" }]);
  assert.equal(def("v3").createdAt, "2026-02-02T00:00:00Z");
  assert.deepEqual(def("v3").issues, [{ number: 7, title: "Seven" }, { number: 8, title: "Issue #8" }]);
  assert.equal(fs.existsSync(p.file("plans/archive/issue-3.json")), true);

  const fromFile = project({ "plans/issue-4.json": {}, "closed.json": [4, null, { number: 5, title: "Five" }, { number: 6 }] });
  const filed = migrate(fromFile, ["--closed-issues-file", fromFile.file("closed.json"), "--dry-run"]);
  assert.match(filed.out, /closed-issue source: file \(3 issues\)/);
  assert.match(filed.out, /archive-plan: plans\/issue-4\.json/);
});

test("migrate never overwrites the archive and skips defs it cannot judge", () => {
  const archived = { kept: true };
  const p = project({
    "state.json": { history: { recentIssues: [{ number: 1 }] } },
    "plans/issue-1.json": {},
    "plans/archive/issue-1.json": archived,
    "releases/v1.json": { status: "shipped" },
    "releases/archive/v1.json": archived,
    "releases/v2.json": "{oops",
    "releases/v3.json": { status: "active" },
  });
  const r = migrate(p, [], { faults: NO_GH });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /WARN: issue-1\.json already in archive/);
  assert.match(r.out, /WARN: v1\.json already in archive/);
  assert.match(r.out, /skip: release v2: unparseable/);
  assert.match(r.out, /skip: release v3: status 'active' not completed\/shipped/);
  assert.deepEqual(p.json("plans/archive/issue-1.json"), archived);
  assert.deepEqual(p.json("releases/archive/v1.json"), archived);
});

test("migrate stops with exit 2 when a write fails", () => {
  const p = project({ "state.json": { history: { recentIssues: [{ number: 1 }] } }, "plans/issue-1.json": {} });
  for (const extra of [[], [{ fn: "unlinkSync", match: "manifest" }]]) {
    const r = migrate(p, [], { faults: { ...NO_GH, fs: [{ fn: "renameSync", match: "manifest" }, ...extra] } });
    assert.equal(r.code, 2);
    assert.match(r.err, /failed to write .*manifest\.json: EIO/);
  }
  assert.equal(fs.existsSync(p.file("plans/issue-1.json")), true);
});

// --- invariants ------------------------------------------------------------

const fired = (files, options) => checkInvariants(project(files).tiki, options).violations.map((v) => `${v.invariant}: ${v.message}`);

test("a snapshot tolerates missing and malformed files and reports the unreadable ones", () => {
  const p = project({
    "state.json": "{oops",
    "plans/notes.json": {},
    "plans/issue-1.json": "{oops",
    "releases/v1.json": "null",
    "releases/v2.json": {},
    "journal.ndjson": '{torn\n\n7\n{"workId":"issue:1","event":"invoked"}\n{"workId":"issue:1","step":"GET"}\n',
  });
  const snap = loadSnapshot(p.tiki);
  assert.deepEqual(snap.state, { activeWork: {}, history: {} });
  assert.deepEqual([...snap.releases.active.keys()], ["v2"]);
  assert.equal(snap.plans.active.size, 0);
  assert.deepEqual(snap.journal, [{ workId: "issue:1", step: "GET" }]);
  assert.deepEqual(snap.problems.map((x) => path.basename(x.file)), ["state.json", "issue-1.json"]);
  assert.deepEqual(loadSnapshot(project({ "state.json": { activeWork: 1, history: 1 } }).tiki).state, { activeWork: {}, history: {} });
  assert.deepEqual(checkInvariants(snap, { only: ["history-unique"] }), { violations: [], checked: ["history-unique"], problems: snap.problems });
});

test("invariants name the work they complain about, with partial records", () => {
  const T = ["2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z"];
  const files = {
    "state.json": {
      activeWork: {
        "issue:1": { pipelineStep: "AUDIT", status: "planning", parentRelease: "v9" },
        "issue:x": { type: "issue", pipelineStep: "GET", status: "pending", parentRelease: "v1" },
        "issue:2": { type: "issue", status: "completed" },
        "issue:3": { type: "issue", status: "completed", parentRelease: "v8" },
        "issue:4": { type: "issue", status: "executing", pipelineStep: "REVIEW", createdAt: T[1] },
      },
      history: {
        recentIssues: [null, { number: 5 }, { number: 6, completedAt: T[1] }, { number: 6, completedAt: T[0] }, { number: 7, completedAt: T[0] }],
        recentReleases: [null, { version: "v2", completedAt: T[1] }, { version: "v3" }],
      },
    },
    "journal.ndjson": [
      { workId: "issue:4", step: "SHIP", ts: T[0] },
      { workId: "issue:4", step: "PLAN" },
      { workId: "issue:4", step: "REVIEW", ts: T[2] },
      { workId: "issue:4", step: "NOPE" },
      { workId: "issue:x", step: "GET" },
    ].map((l) => JSON.stringify(l)).join("\n"),
    "plans/issue-5.json": {},
    "plans/issue-6.json": { createdAt: T[0] },
    "plans/issue-7.json": { updatedAt: T[1] },
    "plans/issue-8.json": {
      audited: true,
      successCriteria: [null],
      requirements: [null, { id: "R1", criteria: ["SC9"] }, { id: "R2", text: "later", outOfScope: "v2" }, { id: "R3", outOfScope: " " }],
    },
    "plans/issue-10.json": { audited: true, requirements: [{ id: "R1", text: "t", outOfScope: "no" }] },
    "plans/archive/issue-9.json": {
      successCriteria: [null, { id: "SC1", kind: "auto" }, { id: "SC2", kind: "auto", abandoned: { reason: "later" } }, { id: "SC3", kind: "auto", abandoned: { reason: " " } }],
    },
    "releases/v1.json": { issues: [1, { number: 2 }, null] },
    "releases/v4.json": { shipped: true },
    "releases/archive/v5.json": { completedAt: T[0] },
    "releases/archive/v6.json": {},
    "releases/archive/v7.json": { completedAt: T[2] },
    "releases/archive/v8.json": {},
  };
  assert.deepEqual(fired(files).sort(), [
    "active-step-has-plan: issue:1 is at AUDIT but plans/issue-1.json does not exist",
    "archived-release-in-history: release v7 is archived but not in history.recentReleases",
    "completed-entry-is-release-child: issue:2 is completed but still in activeWork (ship-finalize should have removed it)",
    "completed-entry-is-release-child: issue:3 is completed with parentRelease v8, but release:v8 is not active",
    "history-unique: history.recentIssues has 6 more than once",
    "journal-floor: issue:4 is at REVIEW but the journal reached PLAN",
    "parent-release-lists-child: issue:1 names parentRelease v9 but no release def v9 exists",
    "parent-release-lists-child: release v1 does not list #null",
    "parent-release-lists-child: release v8 does not list #3",
    "release-def-location: release v4 is shipped but its def is still in releases/, not releases/archive/",
    'requirements-covered: #8 R1: maps to missing criteria SC9',
    'requirements-covered: #8 R3 ("") is covered by no criterion and not marked out of scope',
    'requirements-covered: #8 undefined ("") is covered by no criterion and not marked out of scope',
    "stale-active-plan: issue #5 shipped but plans/issue-5.json is still in the active location",
    "stale-active-plan: issue #6 shipped but plans/issue-6.json is still in the active location",
    "verified-has-evidence: #9 SC1 shipped without passing evidence",
    "verified-has-evidence: #9 SC3 shipped without passing evidence",
  ]);
});

test("invariants CLI: usage errors, text, JSON, --only and --record", () => {
  const p = project({ "state.json": { history: { recentIssues: [{ number: 1 }, { number: 1 }] } }, "plans/issue-2.json": "{oops" });
  const sub = path.join(p.root, "src", "deep");
  fs.mkdirSync(sub, { recursive: true });
  const cli = (args, cwd = sub) => run("invariants.mjs", args, { cwd });
  for (const [r, message] of [
    [cli(["--nope"]), /unknown argument --nope/],
    [cli(["--only", "nope,history-unique"]), /unknown invariant\(s\): nope\n/],
    [cli([], tmpDir()), /no \.tiki at/],
  ]) {
    assert.equal(r.code, 2);
    assert.match(r.err, message);
  }
  const bad = cli([]);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /^TIKI-INVARIANTS: 1 violation\(s\)\n {2}history-unique: .*\n {2}\(unreadable\) .*issue-2\.json: /);
  assert.equal(fs.existsSync(p.file("insights")), false);
  const recorded = cli(["--record", "--json"]);
  assert.equal(JSON.parse(recorded.out).violations.length, 1);
  const finding = JSON.parse(fs.readFileSync(p.file("insights/findings.ndjson"), "utf-8"));
  assert.deepEqual([finding.kind, finding.invariant], ["invariant-violation", "history-unique"]);
  const ok = cli(["--only", "journal-floor", "--tiki-path", p.tiki], tmpDir());
  assert.deepEqual([ok.code, ok.out.split("\n")[0]], [0, "TIKI-INVARIANTS: ok 1 checked"]);
});

// --- update-framework ------------------------------------------------------

test("defaultRun quotes for the Windows shell only, and reports a command that cannot start", (t) => {
  const missing = defaultRun(path.join(tmpDir(), "no-such-command"), []);
  assert.equal(missing.status, null);
  assert.match(missing.stderr, /ENOENT/);
  const real = defaultRun(process.execPath, ["--version"]);
  assert.deepEqual([real.status, real.stdout.trim()], [0, process.version]);

  const seen = [];
  fakeSpawn(t, (cmd, args, { shell }) => {
    seen.push({ args, shell });
    return { status: 0 };
  });
  onPlatform(t, "win32");
  assert.deepEqual(defaultRun("gh", ["plain", 'say "a b"']), { status: 0, stdout: "", stderr: "" });
  onPlatform(t, "linux");
  defaultRun("gh", ["a b"]);
  assert.deepEqual(seen, [
    { args: ["plain", '"say \\"a b\\""'], shell: true },
    { args: ["a b"], shell: false },
  ]);
});

const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
/** A runner for updateFramework: `plugins` is what each `claude plugin list` call returns, in turn. */
const runner = ({ latest = "v2.0.0", plugins, step = ok() }) => (cmd, args) => {
  if (cmd === "gh") return latest ? ok(latest) : { status: 1, stdout: "", stderr: "" };
  if (cmd === "git") return { status: 1, stdout: "", stderr: "" };
  if (args[1] === "list") return plugins ? ok(JSON.stringify(plugins.length > 1 ? plugins.shift() : plugins[0])) : { status: null, stdout: "", stderr: "" };
  return step;
};
const tiki = (extra = {}) => ({ id: "tiki@tiki-v2", ...extra });

test("findPlugin prefers enabled, then newest, and survives odd output", () => {
  const find = (stdout) => findPlugin(() => ok(stdout));
  const list = [tiki({ enabled: true, version: "1.0.0" }), tiki({ version: "9.0.0" }), tiki({ enabled: true, version: "1.2.0" }), tiki({ enabled: true, version: "?" }), { id: 7 }];
  assert.equal(find(JSON.stringify(list.slice(0, 3))).plugin.version, "1.2.0");
  assert.equal(find(JSON.stringify(list.slice(3))).plugin.version, "?");
  assert.equal(find(JSON.stringify([list[3], list[0]])).plugin.version, "?");
  assert.deepEqual(find('{"not":"a list"}'), { plugin: null, claude: true });
  assert.deepEqual(find("oops"), { plugin: null, claude: true });
  assert.equal(compareVersions(undefined, "1.0.0"), null);
});

test("update says how to proceed when neither Tiki nor claude is there", () => {
  const report = updateFramework(tmpDir(), { run: runner({}) });
  assert.equal(report.status, "not-installed");
  assert.match(report.manual[0], /claude CLI was not found/);
  assert.equal(summaryLine(report), "TIKI-UPDATE: not-installed latest=2.0.0 plugin=none copy=none restart=no");
});

test("update reports a failing step by its output, or its exit code when silent", () => {
  const failing = (step) => updateFramework(tmpDir(), { run: runner({ plugins: [[tiki({ version: "1.0.0" })]], step }) }).errors;
  assert.deepEqual(failing({ status: 3, stdout: "from stdout\n", stderr: "" }), ["refresh marketplace failed: from stdout"]);
  assert.deepEqual(failing({ status: 3, stdout: "", stderr: "" }), ["refresh marketplace failed: exit 3"]);
});

test("update copes with a plugin that disappears or has no install path afterwards", () => {
  const gone = updateFramework(tmpDir(), { run: runner({ plugins: [[tiki({ version: "1.0.0" })], []] }) });
  assert.equal(gone.status, "failed");
  assert.match(gone.errors[0], /plugin is still 1\.0\.0 after updating/);
  const moved = updateFramework(tmpDir(), { run: runner({ plugins: [[tiki({ version: "1.0.0", enabled: false })], [tiki({ version: "2.0.0" })]] }) });
  assert.equal(moved.status, "updated");
  assert.match(moved.manual.join("\n"), /is disabled[\s\S]*the plugin copies its scripts[\s\S]*Restart Claude Code/);
  assert.match(summaryLine(moved), /plugin=1\.0\.0->2\.0\.0 copy=none restart=yes/);
});

test("with the latest version unknown, the plugin manager decides", () => {
  const report = updateFramework(tmpDir(), { check: true, run: runner({ latest: null, plugins: [[tiki()]] }) });
  assert.equal(report.status, "update-available");
  assert.equal(summaryLine(report), "TIKI-UPDATE: update-available latest=unknown plugin=? copy=none restart=no");
});

test("check statuses: nothing to do, and only manual steps", () => {
  const dir = tmpDir();
  write(path.join(dir, ".claude/tiki/scripts/.version"), "2.0.0");
  const check = (cwd, plugins) => updateFramework(cwd, { check: true, run: runner({ plugins }) });
  assert.equal(check(dir, [[tiki({ version: "2.0.0" })]]).status, "current");
  const copy = tmpDir();
  write(path.join(copy, ".claude/commands/tiki/get.md"), "x");
  const manual = check(copy, [[]]);
  assert.equal(manual.status, "manual");
  assert.match(summaryLine(manual), /plugin=none copy=\? /);
  const viaPlugin = check(copy, [[tiki({ version: "1.0.0" })]]);
  assert.equal(viaPlugin.steps.at(-1).command.endsWith("<updated plugin>/install.js"), true);
});

test("update CLI: usage errors, text and JSON output, exit 1 on failure", () => {
  const dir = tmpDir();
  const file = write(path.join(dir, "file"), "x");
  for (const args of [["--nope"], ["--project"], ["--project", path.join(dir, "none")], ["--project", file]]) {
    const r = run("update-framework.mjs", args, { cwd: dir });
    assert.equal(r.code, 2);
    assert.match(r.err, /unknown argument --nope|not a directory/);
  }
  const plugins = (version) => JSON.stringify([tiki({ version })]);
  const faults = (marketplaceStatus) => ({
    spawn: [
      { match: "^gh ", stdout: "v2.0.0" },
      { match: "plugin list", stdout: plugins("1.0.0") },
      { match: "marketplace", status: marketplaceStatus, stderr: marketplaceStatus ? "network down" : "" },
      { match: "^claude ", status: 0 },
    ],
  });
  const check = run("update-framework.mjs", ["--check"], { cwd: dir, faults: faults(0) });
  assert.equal(check.code, 0, check.err);
  assert.match(check.out, /^would run: refresh marketplace: claude plugin marketplace update tiki-v2\n/);
  assert.match(check.out, /TIKI-UPDATE: update-available latest=2\.0\.0 plugin=1\.0\.0/);
  const stuck = run("update-framework.mjs", ["--project", dir], { faults: faults(0) });
  assert.equal(stuck.code, 1);
  assert.match(stuck.out, /^ran: refresh marketplace: .*\nran: update plugin: .*\nnote: .*\nerror: plugin is still 1\.0\.0/);
  const failed = run("update-framework.mjs", ["--project", dir], { faults: faults(1) });
  assert.match(failed.out, /^FAILED: refresh marketplace[\s\S]*error: refresh marketplace failed: network down/);
  const json = run("update-framework.mjs", ["--json", "--project", dir], { faults: faults(1) });
  assert.equal(json.code, 1);
  assert.equal(JSON.parse(json.out.slice(0, json.out.lastIndexOf("}") + 1)).status, "failed");
});
