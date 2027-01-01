/** The hook scripts on bad input and failing I/O: they must fail open and say nothing wrong. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { failFs, onPlatform, project, run, tmpDir, write } from "./helpers.mjs";
import { detectDroppedSteps, readHookPayload } from "../scripts/detect-drops.mjs";
import { lockedTarget, matchesLocked, tikiPathFor } from "../scripts/lock-hook.mjs";
import { parseTikiInvocation, recordInvocation } from "../scripts/prompt-hook.mjs";
import { resolveHookScript } from "../scripts/run-hook.mjs";

// --- detect-drops ----------------------------------------------------------

const NOW = Date.parse("2026-03-01T12:00:00Z");
const at = (secondsAgo) => new Date(NOW - secondsAgo * 1000).toISOString();
const invoked = (extra = {}) => ({ ts: at(60), event: "invoked", command: "plan", workId: "issue:1", ...extra });
const ndjson = (...lines) => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
const FINDINGS = "insights/findings.ndjson";
const CURSOR = "insights/drop-cursor.json";

test("detect-drops describes the missing call, with the session and arguments when known", () => {
  const { tiki, json, file } = project({
    "journal.ndjson": ndjson(invoked(), invoked({ command: "yolo", args: "1 fast", sessionId: "s1" }), invoked({ command: "version" })),
    [CURSOR]: { sessions: "junk" },
  });
  const found = detectDroppedSteps(tiki, { now: NOW });
  assert.deepEqual(found.map((f) => [f.command, f.sessionId, f.detail]), [
    ["plan", undefined, "/tiki:plan ended its turn without a 'state.mjs step issue:1 PLAN' call"],
    ["yolo", "s1", "/tiki:yolo 1 fast ended its turn without a 'state.mjs step issue:1 <STEP>' call"],
  ]);
  assert.equal(fs.readFileSync(file(FINDINGS), "utf-8").trim().split("\n").length, 2);
  assert.deepEqual(json(CURSOR).sessions, { "*": at(60) });
  assert.deepEqual(detectDroppedSteps(tiki, { now: NOW }), []);
});

test("detect-drops forgets old sessions and ignores a corrupt cursor", () => {
  const { tiki, json } = project({
    "journal.ndjson": ndjson(invoked({ sessionId: "s1" })),
    [CURSOR]: { sessions: { old: "2025-01-01T00:00:00Z", bad: "?", kept: at(3600) } },
  });
  assert.equal(detectDroppedSteps(tiki, { now: NOW, sessionId: "s1" }).length, 1);
  assert.deepEqual(json(CURSOR).sessions, { kept: at(3600), s1: at(60) });
});

test("detect-drops dry run reports without writing", () => {
  const { tiki } = project({ "journal.ndjson": ndjson(invoked()) });
  assert.equal(detectDroppedSteps(tiki, { now: NOW, dryRun: true }).length, 1);
  assert.deepEqual(fs.readdirSync(tiki), ["journal.ndjson"]);
});

test("detect-drops never throws: no insights folder, or a journal it cannot judge", () => {
  const { tiki } = project({ "journal.ndjson": ndjson(invoked()), insights: "a file" });
  assert.deepEqual(detectDroppedSteps(tiki, { now: NOW }), []);
  assert.deepEqual(detectDroppedSteps(undefined), []);
});

test("readHookPayload returns an empty payload for a terminal or non-object input", (t) => {
  const real = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  t.after(() => (real ? Object.defineProperty(process.stdin, "isTTY", real) : delete process.stdin.isTTY));
  const tty = (value) => Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
  const inputs = ["", "[1", "7", '{"a":1}'];
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (f, ...rest) => (f === 0 ? inputs.shift() : read(f, ...rest)));
  tty(true);
  assert.deepEqual(readHookPayload(), {});
  assert.equal(inputs.length, 4);
  tty(false);
  assert.deepEqual([readHookPayload(), readHookPayload(), readHookPayload(), readHookPayload()], [{}, {}, {}, { a: 1 }]);
});

test("detect-drops CLI prints its findings", () => {
  const { root, tiki } = project({ "journal.ndjson": ndjson(invoked({ ts: new Date(Date.now() - 1000).toISOString(), sessionId: "s1" })) });
  const other = run("detect-drops.mjs", ["--tiki-path", tiki, "--session", "s2"]);
  assert.deepEqual(JSON.parse(other.out), { findings: [] });
  const r = run("detect-drops.mjs", [], { cwd: root });
  assert.equal(JSON.parse(r.out).findings[0].workId, "issue:1");
});

// --- prompt-hook -----------------------------------------------------------

test("prompt-hook parses commands without arguments and ignores non-strings", () => {
  assert.deepEqual(parseTikiInvocation("/tiki:version"), { command: "version" });
  assert.equal(parseTikiInvocation(7), null);
});

test("recordInvocation creates .tiki, and returns null when it cannot write", () => {
  const tiki = path.join(tmpDir(), ".tiki");
  assert.equal(recordInvocation(tiki, { prompt: "/tiki:get 1" }).workId, "issue:1");
  assert.equal(fs.existsSync(path.join(tiki, "journal.ndjson")), true);
  const file = write(path.join(tmpDir(), "plain"), "x");
  assert.equal(recordInvocation(file, { prompt: "/tiki:get 1" }), null);
  assert.equal(recordInvocation(tiki, undefined), null);
});

test("prompt-hook is silent and exits 0 whatever happens", () => {
  const hook = (payload, args = [], opts = {}) => {
    const r = run("prompt-hook.mjs", args, { input: typeof payload === "string" ? payload : JSON.stringify(payload), ...opts });
    assert.deepEqual([r.code, r.out, r.err], [0, "", ""]);
  };
  const p = project();
  const lines = () => (fs.existsSync(p.file("journal.ndjson")) ? fs.readFileSync(p.file("journal.ndjson"), "utf-8").trim().split("\n").length : 0);
  hook("null");
  hook({ prompt: "hello", cwd: p.root });
  assert.equal(lines(), 0);
  hook({ prompt: "/tiki:get 1", cwd: p.root });
  assert.equal(lines(), 1);
  // A cwd that is a file cannot be entered: the hook keeps its own folder.
  hook({ prompt: "/tiki:get 1", cwd: write(path.join(tmpDir(), "f"), "x") }, [], { cwd: p.root });
  assert.equal(lines(), 2);
  hook({ prompt: "/tiki:get 1" }, ["--tiki-path", p.tiki]);
  assert.equal(lines(), 3);
  // From a worktree the journal is the main repo's, without the usual stderr note.
  const worktree = tmpDir();
  write(path.join(worktree, ".git"), `gitdir: ${p.root}/.git/worktrees/w1\n`);
  hook({ prompt: "/tiki:get 1", cwd: worktree });
  assert.equal(lines(), 4);
  hook({ prompt: "/tiki:get 1" }, [], { faults: { cwd: true } });
  assert.equal(lines(), 4);
});

// --- lock-hook -------------------------------------------------------------

test("lock matching ignores case only on Windows, and never matches an empty entry", (t) => {
  assert.equal(matchesLocked("/r/a.js", "./"), false);
  onPlatform(t, "win32");
  assert.equal(matchesLocked("C:\\R\\Test\\A.js", "test/a.js"), true);
  onPlatform(t, "linux");
  assert.equal(matchesLocked("/r/Test/A.js", "test/a.js"), false);
  assert.equal(matchesLocked("/r/test/a.js", "test/a.js"), true);
});

test("tikiPathFor follows a worktree to the main repo and tolerates an odd .git file", () => {
  const main = tmpDir();
  const worktree = tmpDir();
  write(path.join(worktree, ".git"), `gitdir: ${main}/.git/worktrees/w1`);
  fs.mkdirSync(path.join(worktree, "src"));
  assert.equal(tikiPathFor(path.join(worktree, "src")), path.join(main, ".tiki"));
  const submodule = tmpDir();
  write(path.join(submodule, ".git"), "gitdir: ../.git/modules/x");
  assert.equal(tikiPathFor(submodule), path.join(submodule, ".tiki"));
  const plain = tmpDir();
  assert.equal(tikiPathFor(plain), path.join(plain, ".tiki"));
});

test("lockedTarget allows anything it cannot tie to a locked test", () => {
  const executing = { status: "executing", pipelineStep: "EXECUTE" };
  const p = project({
    "state.json": { activeWork: { "release:v1": executing, "issue:1": null, "issue:2": { status: "planning" }, "issue:3": executing, "issue:4": executing, "issue:5": executing } },
    "plans/issue-3.json": {},
    "plans/issue-5.json": { lockedFiles: [7, "test/a.js"] },
  });
  const edit = (tool_input, extra = {}) => lockedTarget({ tool_name: "Edit", cwd: p.root, tool_input, ...extra });
  assert.deepEqual(edit({ file_path: "test/a.js" }), { issue: 5, locked: "test/a.js" });
  assert.deepEqual(edit({ notebook_path: "test/a.js" }), { issue: 5, locked: "test/a.js" });
  assert.equal(edit({ file_path: "src/a.js" }), null);
  assert.equal(edit(undefined), null);
  assert.equal(edit({ file_path: "" }), null);
  assert.equal(edit({ file_path: "test/a.js" }, { tool_name: "Read" }), null);
  assert.equal(lockedTarget(null), null);
  const file_path = path.join(p.root, "test/a.js");
  assert.deepEqual(lockedTarget({ tool_name: "Edit", tool_input: { file_path } }, { tikiPath: p.tiki }), { issue: 5, locked: "test/a.js" });
  for (const state of ["{oops", "7", '{"activeWork":null}']) {
    write(p.file("state.json"), state);
    assert.equal(edit({ file_path: "test/a.js" }), null);
  }
});

test("lock-hook CLI blocks with exit 2 and fails open on bad input or an internal error", () => {
  const p = project({
    "state.json": { activeWork: { "issue:5": { status: "executing", pipelineStep: "EXECUTE" } } },
    "plans/issue-5.json": { lockedFiles: ["test/a.js"] },
  });
  const call = { tool_name: "Write", tool_input: { file_path: "test/a.js" } };
  const hook = (input, opts) => run("lock-hook.mjs", [], { cwd: p.root, input, ...opts });
  const blocked = hook(JSON.stringify(call));
  assert.equal(blocked.code, 2);
  assert.match(blocked.err, /test\/a\.js is a locked test for issue #5/);
  for (const [input, opts] of [["{oops"], ["null"], [JSON.stringify(call), { faults: { cwd: true } }]]) {
    const r = hook(input, opts);
    assert.deepEqual([r.code, r.err], [0, ""]);
  }
});

// --- run-hook --------------------------------------------------------------

function hooked(name, entry, files = {}) {
  const p = project({ "hooks/hooks.json": { hooks: { [name]: entry } }, ...files });
  p.run = (args = [], opts = {}) => run("run-hook.mjs", [name, "--tiki-path", p.tiki, ...args], opts);
  return p;
}

test("run-hook rejects bad arguments", () => {
  const p = hooked("pre-ship", { enabled: true }, { "hooks/pre-ship.sh": "", "hooks/pre-ship.ps1": "" });
  for (const [args, message] of [
    [[], /missing <hook-name>/],
    [["pre-ship", "--env"], /--env requires a KEY=VALUE/],
    [["pre-ship", "--tiki-path", p.tiki, "--env", "=x"], /has an empty key/],
    [["pre-ship", "--tiki-path", p.tiki, "--env", "x"], /not in KEY=VALUE form/],
  ]) {
    const r = run("run-hook.mjs", args);
    assert.equal(r.code, 1);
    assert.match(r.err, message);
  }
});

test("run-hook skips, and with --debug says why", () => {
  const cases = [
    [project(), /no registry at/],
    [project({ "hooks/hooks.json": "{oops" }), /registry is not valid JSON/],
    [project({ "hooks/hooks.json": "7" }), /skipped: no registry/],
    [project({ "hooks/hooks.json/x": "a folder" }), /failed to read/],
    [project({ "hooks/hooks.json": { hooks: 7 } }), /not present in registry/],
    [project({ "hooks/hooks.json": { hooks: { "pre-ship": { enabled: false } } } }), /skipped: disabled/],
  ];
  for (const [p, message] of cases) {
    const r = run("run-hook.mjs", ["pre-ship", "--debug"], { cwd: p.root });
    assert.equal(r.code, 0);
    assert.match(r.err, message);
    const silent = run("run-hook.mjs", ["pre-ship"], { cwd: p.root });
    assert.deepEqual([silent.code, silent.err], [0, ""]);
  }
});

test("run-hook outside a repo uses the folder itself", () => {
  const dir = tmpDir();
  const r = run("run-hook.mjs", ["pre-ship", "--debug"], { cwd: dir });
  assert.equal(r.code, 0);
  assert.ok(r.err.includes(path.join(dir, ".tiki", "hooks", "hooks.json")), r.err);
});

test("run-hook names the script it could not find", () => {
  assert.match(hooked("post-ship", { enabled: true }).run().err, /looked for post-ship\.\{ps1\|sh\}/);
  assert.match(hooked("post-ship", { enabled: true, script: "mine.sh" }).run().err, /looked for mine\.sh/);
});

test("run-hook picks the runner for the platform", () => {
  const p = hooked("phase-start", { enabled: true }, { "hooks/phase-start.sh": "", "hooks/phase-start.ps1": "" });
  const ok = { spawn: [{ match: ".", status: 0 }] };
  const win = p.run(["--debug"], { faults: { ...ok, platform: "win32" } });
  assert.match(win.err, /via powershell: .*phase-start\.ps1\n.*completed successfully/);
  const linux = p.run(["--debug"], { faults: { ...ok, platform: "linux" } });
  assert.match(linux.err, /via bash: .*phase-start\.sh/);
});

test("run-hook: only pre-* hooks block, including when they cannot start or are killed", () => {
  for (const [spawn, code, message] of [
    [{ status: 7 }, 7, /exited 7/],
    [{ status: null }, 1, /exited 1/],
    [{ status: null, error: "ENOENT" }, 1, /failed to launch .*: ENOENT/],
  ]) {
    const faults = { spawn: [{ match: ".", ...spawn }] };
    for (const [name, expected] of [["pre-ship", code], ["post-ship", 0]]) {
      const r = hooked(name, { enabled: true }, { [`hooks/${name}.sh`]: "", [`hooks/${name}.ps1`]: "" }).run([], { faults });
      assert.equal(r.code, expected);
      assert.match(r.err, message);
      assert.match(r.err, name === "pre-ship" ? /BLOCKING|failed to launch/ : /non-blocking/);
    }
  }
});

test("resolveHookScript honors an unusual registry filename, .ps1 only on Windows", (t) => {
  const { file } = project({ "hooks/custom.PS1.txt": "", "hooks/tool.py": "" });
  const hooks = file("hooks");
  onPlatform(t, "linux");
  assert.deepEqual(resolveHookScript(hooks, "pre-ship", "tool.py"), { file: path.join(hooks, "tool.py"), runner: "bash" });
  write(path.join(hooks, "odd.ps1"), "");
  const exists = fs.existsSync;
  // Report the file only under the registry's own spelling, as a case-sensitive disk would.
  t.mock.method(fs, "existsSync", (f) => (/odd/i.test(f) ? path.basename(f) === "odd.PS1" : exists(f)));
  assert.equal(resolveHookScript(hooks, "pre-ship", "odd.PS1"), null);
  onPlatform(t, "win32");
  assert.deepEqual(resolveHookScript(hooks, "pre-ship", "odd.PS1"), { file: path.join(hooks, "odd.PS1"), runner: "powershell" });
});

// --- bootstrap-scripts -----------------------------------------------------

test("bootstrap still installs when plugin.json is unreadable or has no version", () => {
  for (const fault of [{ code: "EIO" }, { returns: "{}" }]) {
    const p = project();
    const r = run("bootstrap-scripts.mjs", [], {
      cwd: p.root,
      env: { CLAUDE_PROJECT_DIR: p.root },
      faults: { fs: [{ fn: "readFileSync", match: "plugin\\.json$", ...fault }] },
    });
    assert.equal(r.code, 0);
    assert.match(r.err, /could not read plugin version/);
    assert.match(r.out, /\(vunknown\)/);
    assert.equal(fs.existsSync(path.join(p.root, ".claude/tiki/scripts/state.mjs")), true);
  }
});

test("bootstrap warns and exits 0 when it cannot install", () => {
  const p = project();
  write(path.join(p.root, ".claude"), "a file");
  const r = run("bootstrap-scripts.mjs", [], { cwd: p.root, env: { CLAUDE_PROJECT_DIR: "" } });
  assert.deepEqual([r.code, r.out], [0, ""]);
  assert.match(r.err, /^tiki bootstrap: failed: /);
});

test("a cursor that cannot be saved does not lose the finding", (t) => {
  const { tiki, file } = project({ "journal.ndjson": ndjson(invoked()) });
  failFs(t, "renameSync", /drop-cursor/);
  assert.equal(detectDroppedSteps(tiki, { now: NOW }).length, 1);
  assert.equal(fs.existsSync(file(CURSOR)), false);
});
