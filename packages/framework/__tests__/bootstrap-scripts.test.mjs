/**
 * Tests for packages/framework/scripts/bootstrap-scripts.mjs — the plugin
 * SessionStart bootstrap that copies framework scripts into a project's
 * .claude/tiki/scripts/ so command bodies resolve them on plugin-only
 * installs (#268, Fix A).
 *
 * Uses Node's built-in `node:test` runner (zero test devDependencies — the
 * Windows pnpm reparse-point block documented in CLAUDE.md makes adding new
 * devDeps painful; node:test sidesteps it). Mirrors state.test.mjs
 * conventions: temp dirs under os.tmpdir(), spawn the real script with cwd
 * set, best-effort cleanup.
 *
 * Run with:
 *   pnpm -C packages/framework test
 *   # or directly:
 *   node --test packages/framework/__tests__/
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRAMEWORK = path.resolve(__dirname, "..");
const BOOTSTRAP = path.join(FRAMEWORK, "scripts", "bootstrap-scripts.mjs");
const SCRIPTS_SOURCE = path.join(FRAMEWORK, "scripts");

const PLUGIN_VERSION = JSON.parse(
  fs.readFileSync(path.join(FRAMEWORK, ".claude-plugin", "plugin.json"), "utf8")
).version;

const CANONICAL_SCRIPTS = fs
  .readdirSync(SCRIPTS_SOURCE)
  .filter((f) => f.endsWith(".mjs"))
  .sort();

// ---------------------------------------------------------------------------
// Shared tmp-dir helpers.
// ---------------------------------------------------------------------------

const tmpDirs = [];

async function makeTmpDir(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));
  const real = await fsp.realpath(dir);
  tmpDirs.push(real);
  return real;
}

after(async () => {
  for (const dir of tmpDirs) {
    try {
      await fsp.rm(dir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
});

/** Run the real bootstrap script in `cwd`; `env` adds to a clean hook environment. */
function runBootstrap(cwd, env = {}) {
  const { CLAUDE_PROJECT_DIR: _outer, ...base } = process.env;
  return spawnSync(process.execPath, [BOOTSTRAP], { cwd, encoding: "utf-8", env: { ...base, ...env } });
}

/** A project with `markers` (".git/" = directory, ".git" = worktree file) and a nested folder. */
async function makeProject(prefix, markers) {
  const root = await makeTmpDir(prefix);
  const sub = path.join(root, "apps", "web");
  fs.mkdirSync(sub, { recursive: true });
  for (const m of markers) {
    if (m.endsWith("/")) fs.mkdirSync(path.join(root, m));
    else fs.writeFileSync(path.join(root, m), "gitdir: /elsewhere/.git/worktrees/x\n");
  }
  return { root, sub };
}

const installedIn = (dir) => fs.existsSync(path.join(targetDir(dir), "state.mjs"));
const hasClaudeDir = (dir) => fs.existsSync(path.join(dir, ".claude"));

const targetDir = (project) => path.join(project, ".claude", "tiki", "scripts");
const markerFile = (project) => path.join(targetDir(project), ".version");

// ---------------------------------------------------------------------------
// (a) Fresh project: full delivery + marker + one-line stdout.
// ---------------------------------------------------------------------------

test("fresh project: copies every canonical .mjs, writes .version marker, prints one line", async () => {
  const project = await makeTmpDir("tiki-bootstrap-fresh");

  const result = runBootstrap(project);
  assert.equal(result.status, 0, `exited non-zero: stderr=${result.stderr}`);

  const installed = fs
    .readdirSync(targetDir(project))
    .filter((f) => f.endsWith(".mjs"))
    .sort();
  assert.deepEqual(installed, CANONICAL_SCRIPTS, "all canonical scripts must be delivered");
  // Guard against the canonical set silently shrinking: the contract is 5 scripts.
  for (const expected of [
    "bootstrap-scripts.mjs",
    "mark-audited.mjs",
    "reconcile-state.mjs",
    "run-hook.mjs",
    "state.mjs",
  ]) {
    assert.ok(installed.includes(expected), `${expected} must be delivered`);
  }

  assert.equal(
    fs.readFileSync(markerFile(project), "utf8"),
    PLUGIN_VERSION,
    ".version marker must contain the plugin.json version"
  );

  assert.equal(
    result.stdout,
    `tiki: installed framework scripts -> .claude/tiki/scripts/ (v${PLUGIN_VERSION})\n`,
    "stdout must be exactly the one-line install message"
  );
});

// ---------------------------------------------------------------------------
// (b) Re-run at same version: silent no-op, copy skipped entirely.
// ---------------------------------------------------------------------------

test("re-run at same version: exit 0, empty stdout, files untouched", async () => {
  const project = await makeTmpDir("tiki-bootstrap-rerun");
  assert.equal(runBootstrap(project).status, 0);

  // Sentinel: vandalize a copied file. If the re-run skips the copy (as it
  // must, marker matches), the garbage survives.
  const sentinel = path.join(targetDir(project), "state.mjs");
  fs.writeFileSync(sentinel, "GARBAGE-SENTINEL");

  const rerun = runBootstrap(project);
  assert.equal(rerun.status, 0, `re-run exited non-zero: stderr=${rerun.stderr}`);
  assert.equal(rerun.stdout, "", "re-run at same version must print nothing");
  assert.equal(
    fs.readFileSync(sentinel, "utf8"),
    "GARBAGE-SENTINEL",
    "re-run must not re-copy when the .version marker matches"
  );
});

// ---------------------------------------------------------------------------
// (c) Stale marker: re-copies and updates the marker.
// ---------------------------------------------------------------------------

test("stale .version marker: re-run re-copies scripts and updates the marker", async () => {
  const project = await makeTmpDir("tiki-bootstrap-stale");
  assert.equal(runBootstrap(project).status, 0);

  const sentinel = path.join(targetDir(project), "state.mjs");
  fs.writeFileSync(sentinel, "GARBAGE-SENTINEL");
  fs.writeFileSync(markerFile(project), "0.0.0");

  const rerun = runBootstrap(project);
  assert.equal(rerun.status, 0, `re-run exited non-zero: stderr=${rerun.stderr}`);
  assert.match(rerun.stdout, /tiki: installed framework scripts/);

  const canonical = fs.readFileSync(path.join(SCRIPTS_SOURCE, "state.mjs"), "utf8");
  assert.equal(
    fs.readFileSync(sentinel, "utf8"),
    canonical,
    "stale marker must trigger a re-copy restoring canonical content"
  );
  assert.equal(fs.readFileSync(markerFile(project), "utf8"), PLUGIN_VERSION);
});

// ---------------------------------------------------------------------------
// (d) Non-Tiki project: NEVER creates .tiki/ as a side effect.
// ---------------------------------------------------------------------------

test("project without .tiki/: bootstrap does not create it", async () => {
  const project = await makeTmpDir("tiki-bootstrap-no-tiki");

  const result = runBootstrap(project);
  assert.equal(result.status, 0);
  assert.equal(
    fs.existsSync(path.join(project, ".tiki")),
    false,
    "SessionStart bootstrap must never create .tiki/ (it fires in EVERY project)"
  );
});

// ---------------------------------------------------------------------------
// (e) Tiki project: stamps .tiki/.framework-version.
// ---------------------------------------------------------------------------

test("project with .tiki/: stamps .tiki/.framework-version with the plugin version", async () => {
  const project = await makeTmpDir("tiki-bootstrap-with-tiki");
  await fsp.mkdir(path.join(project, ".tiki"), { recursive: true });

  const result = runBootstrap(project);
  assert.equal(result.status, 0);
  assert.equal(
    fs.readFileSync(path.join(project, ".tiki", ".framework-version"), "utf8"),
    PLUGIN_VERSION,
    ".framework-version must be the plugin version, no trailing newline (matches install.js)"
  );
});

// ---------------------------------------------------------------------------
// (f) A session in a subfolder installs at the project root, not in the subfolder.
// ---------------------------------------------------------------------------

for (const [name, markers] of [
  ["git repo", [".git/"]],
  ["git worktree", [".git"]],
  ["Tiki project without git", [".tiki/"]],
]) {
  test(`subfolder of a ${name}: installs at the root and says where to run from`, async () => {
    const { root, sub } = await makeProject("tiki-bootstrap-sub", markers);
    const result = runBootstrap(sub);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(installedIn(root), "scripts belong at the root");
    assert.ok(!hasClaudeDir(sub) && !hasClaudeDir(path.dirname(sub)), "no stray .claude/ below the root");
    assert.ok(result.stdout.includes(`commands from ${root}\n`), result.stdout);
  });
}

test("subfolder re-run: silent without .tiki/, repeats only the root line with it", async () => {
  const { root, sub } = await makeProject("tiki-bootstrap-sub-rerun", [".git/"]);
  runBootstrap(sub);
  assert.equal(runBootstrap(sub).stdout, "", "a non-Tiki repo sees no noise");
  fs.mkdirSync(path.join(root, ".tiki"));
  assert.match(runBootstrap(sub).stdout, /^tiki: this session is not in the project root\..*\n$/);
  assert.equal(runBootstrap(root).stdout, "", "silent at the root");
});

test("subfolder: stamps the root's .tiki/ and creates none below it", async () => {
  const { root, sub } = await makeProject("tiki-bootstrap-sub-stamp", [".git/", ".tiki/"]);
  runBootstrap(sub);
  assert.equal(fs.readFileSync(path.join(root, ".tiki", ".framework-version"), "utf8"), PLUGIN_VERSION);
  assert.equal(fs.existsSync(path.join(sub, ".tiki")), false);
});

test("CLAUDE_PROJECT_DIR wins over a cwd that has moved to another repo", async () => {
  const mine = await makeProject("tiki-bootstrap-env", [".git/"]);
  const other = await makeProject("tiki-bootstrap-env-other", [".git/"]);
  assert.equal(runBootstrap(other.sub, { CLAUDE_PROJECT_DIR: mine.sub }).status, 0);
  assert.ok(installedIn(mine.root));
  assert.ok(!hasClaudeDir(other.root) && !hasClaudeDir(other.sub));
});

test("a CLAUDE_PROJECT_DIR that does not exist falls back to the cwd", async () => {
  const { root, sub } = await makeProject("tiki-bootstrap-env-gone", [".git/"]);
  assert.equal(runBootstrap(sub, { CLAUDE_PROJECT_DIR: path.join(root, "gone") }).status, 0);
  assert.ok(installedIn(root));
});

test("the home folder is not a project root, even with .git and .tiki in it", async () => {
  const { root: home, sub } = await makeProject("tiki-bootstrap-home", [".git/", ".tiki/"]);
  assert.equal(runBootstrap(sub, { HOME: home, USERPROFILE: home }).status, 0);
  assert.ok(installedIn(sub), "a folder with no project above it is its own root");
  assert.ok(!hasClaudeDir(home));
});

test("Windows: a differently cased CLAUDE_PROJECT_DIR is still the root", { skip: process.platform !== "win32" }, async () => {
  const { root } = await makeProject("tiki-bootstrap-case", [".git/", ".tiki/"]);
  const spelled = root[0].toLowerCase() + root.slice(1);
  runBootstrap(root, { CLAUDE_PROJECT_DIR: spelled });
  assert.equal(runBootstrap(root, { CLAUDE_PROJECT_DIR: spelled }).stdout, "");
});
