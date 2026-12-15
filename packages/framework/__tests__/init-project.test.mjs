/**
 * init-project.mjs — `/tiki:init`, the terminal counterpart of the desktop's
 * "Initialize Tiki here".
 *
 *   - a blank folder gets state.json, config.json and a .gitignore that keeps
 *     Tiki's runtime files out of git (#307);
 *   - a second run changes nothing (byte-identical) and says so;
 *   - an existing .gitignore is appended to, never rewritten;
 *   - existing state/config are never overwritten;
 *   - --dry-run writes nothing;
 *   - a tracked state.json is reported;
 *   - the desktop's STARTER_GITIGNORE ignores the same runtime files.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { initProject, TIKI_GITIGNORE_LINES, missingGitignoreLines, DEFAULT_CONFIG } from "../scripts/init-project.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(__dirname, "..", "scripts", "init-project.mjs");
const REPO = path.resolve(__dirname, "..", "..", "..");

const temps = [];
after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});
function tmpProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiki-init-"));
  temps.push(dir);
  return dir;
}
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.name === ".git") continue;
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p, "utf-8");
    }
  };
  walk(dir);
  return out;
}
function git(dir, args) {
  return spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, encoding: "utf-8" });
}

test("a blank folder is initialized: state, config, gitignore; CLI prints TIKI-INIT", () => {
  const dir = tmpProject();
  const r = spawnSync(process.execPath, [SCRIPT, "--project", dir], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^TIKI-INIT: initialized state=created config=created .*gitignore=created/m);
  assert.match(r.stdout, /WARNING: not a git repository/);

  const state = JSON.parse(fs.readFileSync(path.join(dir, ".tiki", "state.json"), "utf-8"));
  assert.deepEqual(state, { schemaVersion: 1, activeWork: {} });
  const config = JSON.parse(fs.readFileSync(path.join(dir, ".tiki", "config.json"), "utf-8"));
  assert.deepEqual(config, DEFAULT_CONFIG);
  const ignore = fs.readFileSync(path.join(dir, ".gitignore"), "utf-8");
  assert.deepEqual(missingGitignoreLines(ignore), []);
});

test("a second run is a byte-identical no-op and reports already-initialized", () => {
  const dir = tmpProject();
  initProject(dir);
  const before = snapshot(dir);
  const report = initProject(dir);
  assert.equal(report.status, "already-initialized");
  assert.ok(Object.values(report.items).every((s) => s === "present" || s === "unknown"), JSON.stringify(report.items));
  assert.deepEqual(snapshot(dir), before);
});

test("an existing .gitignore is appended to (only missing lines); user lines are kept", () => {
  const dir = tmpProject();
  const mine = "node_modules/\n.env\n.tiki/journal.ndjson"; // no trailing newline, one Tiki line already there
  fs.writeFileSync(path.join(dir, ".gitignore"), mine);
  const report = initProject(dir);
  assert.equal(report.items.gitignore, "updated");
  assert.ok(!report.gitignoreAdded.includes(".tiki/journal.ndjson"));
  const after = fs.readFileSync(path.join(dir, ".gitignore"), "utf-8");
  assert.ok(after.startsWith(mine + "\n"), "user's content is untouched and the last line is terminated");
  assert.deepEqual(missingGitignoreLines(after), []);
  assert.equal(after.split("\n").filter((l) => l === ".tiki/journal.ndjson").length, 1, "no duplicate line");
});

test("existing state and config are never overwritten", () => {
  const dir = tmpProject();
  const tiki = path.join(dir, ".tiki");
  fs.mkdirSync(tiki);
  const state = '{"schemaVersion":1,"activeWork":{"issue:7":{"type":"issue"}}}';
  const config = '{"workflow":{"verification":{"tdd":"required"}}}';
  fs.writeFileSync(path.join(tiki, "state.json"), state);
  fs.writeFileSync(path.join(tiki, "config.json"), config);
  const report = initProject(dir);
  assert.equal(report.items.state, "present");
  assert.equal(report.items.config, "present");
  assert.equal(fs.readFileSync(path.join(tiki, "state.json"), "utf-8"), state);
  assert.equal(fs.readFileSync(path.join(tiki, "config.json"), "utf-8"), config);
});

test("--dry-run reports what it would do and writes nothing", () => {
  const dir = tmpProject();
  const r = spawnSync(process.execPath, [SCRIPT, "--project", dir, "--dry-run"], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /TIKI-INIT: initialized .*\[dry-run\]/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("bad arguments exit 1", () => {
  const dir = tmpProject();
  assert.equal(spawnSync(process.execPath, [SCRIPT, "--project", path.join(dir, "nope")]).status, 1);
  assert.equal(spawnSync(process.execPath, [SCRIPT, "--bogus"], { cwd: dir }).status, 1);
});

test("in a git repo: a tracked state.json is reported; a missing origin is reported", () => {
  const dir = tmpProject();
  assert.equal(git(dir, ["init", "-q"]).status, 0);
  fs.mkdirSync(path.join(dir, ".tiki"));
  fs.writeFileSync(path.join(dir, ".tiki", "state.json"), '{"schemaVersion":1,"activeWork":{}}');
  git(dir, ["add", ".tiki/state.json"]);
  git(dir, ["commit", "-q", "-m", "x"]);
  const report = initProject(dir);
  assert.equal(report.gitRepo, true);
  assert.ok(report.warnings.some((w) => /tracked in git.*\.tiki\/state\.json/.test(w)), report.warnings.join("\n"));
  assert.ok(report.warnings.some((w) => /no 'origin' remote/.test(w)));
});

test("the desktop's STARTER_GITIGNORE ignores the same runtime files (parity)", () => {
  const rs = fs.readFileSync(path.join(REPO, "apps", "desktop", "src-tauri", "src", "fs_utils.rs"), "utf-8");
  const m = rs.match(/const STARTER_GITIGNORE: &str = "([\s\S]*?)";/);
  assert.ok(m, "STARTER_GITIGNORE literal found");
  const text = m[1].replace(/\\n\\\r?\n/g, "\n").replace(/\\n/g, "\n");
  assert.deepEqual(missingGitignoreLines(text), [], "fs_utils.rs STARTER_GITIGNORE is missing Tiki runtime lines");
  assert.ok(!/state\.json.*COMMITTED|COMMITTED.*state\.json/.test(text), "must not tell users to commit state.json (#307)");
  assert.ok(TIKI_GITIGNORE_LINES.includes(".tiki/state.json"));
});
