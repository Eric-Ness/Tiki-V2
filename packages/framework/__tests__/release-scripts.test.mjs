/** scripts/version-bump.mjs and the command line of scripts/check-release-readiness.mjs, always on a temp checkout. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readJson, run, SCRIPTS, tmpDir, write } from "./helpers.mjs";
import { checkReleaseReadiness } from "../../../scripts/check-release-readiness.mjs";

const REPO_SCRIPTS = path.resolve(SCRIPTS, "../../../scripts");
const bump = (...args) => run(path.join(REPO_SCRIPTS, "version-bump.mjs"), args);
const gate = (...args) => run(path.join(REPO_SCRIPTS, "check-release-readiness.mjs"), args);

const VERSION_FILES = [
  "package.json",
  "apps/desktop/src-tauri/tauri.conf.json",
  "apps/desktop/src-tauri/Cargo.toml",
  "packages/framework/.claude-plugin/plugin.json",
  ".tiki/.framework-version",
];

/** A checkout at `version` whose release 2.0.0 is ready, plus or instead of `files`. */
function checkout(version = "2.0.0", files = {}) {
  const root = tmpDir();
  const all = {
    "package.json": { name: "r", version },
    "apps/desktop/src-tauri/tauri.conf.json": { version },
    "apps/desktop/src-tauri/Cargo.toml": `[package]\nversion = "${version}"\n[dependencies.x]\nversion = "9"\n`,
    "packages/framework/.claude-plugin/plugin.json": { version },
    ".tiki/.framework-version": version,
    ".tiki/releases/archive/v2.0.0.json": { version: "v2.0.0", status: "shipped", issues: [{ number: 1 }] },
    ".tiki/releases/v2.0.0-changelog.md": "# v2.0.0",
    ".tiki/plans/archive/issue-1.json": { audited: true },
    ...files,
  };
  for (const [rel, content] of Object.entries(all)) if (content !== null) write(path.join(root, rel), content);
  return root;
}

test("version-bump without a version prints its usage and exits 1", () => {
  const r = bump();
  assert.equal(r.code, 1);
  assert.match(r.err, /Usage: pnpm version-bump <version>/);
});

test("version-bump writes all five files and nothing else", () => {
  const root = checkout("1.0.0");
  const r = bump("v2.0.0", root);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Version bumped to 2\.0\.0/);
  assert.deepEqual(readJson(path.join(root, "package.json")), { name: "r", version: "2.0.0" });
  const text = (i) => fs.readFileSync(path.join(root, VERSION_FILES[i]), "utf-8");
  assert.equal(readJson(path.join(root, VERSION_FILES[1])).version, "2.0.0");
  assert.equal(text(2), '[package]\nversion = "2.0.0"\n[dependencies.x]\nversion = "9"\n');
  assert.equal(readJson(path.join(root, VERSION_FILES[3])).version, "2.0.0");
  assert.equal(text(4), "2.0.0");
});

test("version-bump exits 1 when a file could not be updated", () => {
  const root = checkout("1.0.0", { "package.json": "{oops" });
  const r = bump("2.0.0", root);
  assert.equal(r.code, 1);
  assert.match(r.err, /Failed to update .*package\.json/);
  assert.match(r.err, /NOT fully bumped/);
  assert.doesNotMatch(r.out, /Version bumped/);
  assert.equal(readJson(path.join(root, VERSION_FILES[1])).version, "2.0.0");
});

test("the gate's command line: usage 2, ready 0, not ready 1, broken def 2", () => {
  const usage = gate();
  assert.equal(usage.code, 2);
  assert.match(usage.err, /Usage: node scripts\/check-release-readiness\.mjs <version>/);

  const ready = gate("v2.0.0", checkout());
  assert.equal(ready.code, 0, ready.err);
  assert.match(ready.out, /Release readiness OK for v2\.0\.0/);
  assert.match(ready.err, /WARN: state\.json not present/);

  const notReady = gate("3.0.0", checkout());
  assert.equal(notReady.code, 1);
  assert.match(notReady.err, /FAILED for 3\.0\.0:\n {2}- release def not found/);

  const broken = gate("2.0.0", checkout("2.0.0", { ".tiki/releases/archive/v2.0.0.json": "{oops" }));
  assert.equal(broken.code, 2);
  assert.match(broken.err, /check-release-readiness error: /);
});

test("the gate names unreadable state, plans and version files", async () => {
  const root = checkout("2.0.0", {
    ".tiki/state.json": "{oops",
    ".tiki/releases/archive/v2.0.0.json": { issues: [1, 2, null] },
    ".tiki/plans/archive/issue-1.json": "{oops",
    ".tiki/plans/issue-2.json": { audited: true, successCriteria: [null, { id: "SC1", verified: false }, { id: "SC2", verified: false, category: "ui", description: "d" }] },
    "apps/desktop/src-tauri/Cargo.toml": "[package]\n",
    "package.json": null,
  });
  const { ok, failures, warnings } = await checkReleaseReadiness(path.join(root, ".tiki"), "2.0.0");
  assert.equal(ok, false);
  for (const message of [/^state\.json unparseable$/, /^issue #1: plan unreadable$/, /Cargo\.toml is "\(none\)"/, /version file unreadable: .*package\.json/]) {
    assert.ok(failures.some((f) => message.test(f)), `${message} in ${failures.join("; ")}`);
  }
  assert.deepEqual(warnings.filter((w) => w.startsWith("#2")).length, 1);
  const empty = await checkReleaseReadiness(path.join(checkout("2.0.0", { ".tiki/releases/archive/v2.0.0.json": {} }), ".tiki"), "2.0.0");
  assert.deepEqual(empty.failures, []);
});

test("the gate fails on reconcile drift and on a broken invariant", async () => {
  const root = checkout("2.0.0", {
    "packages/framework/scripts/reconcile-state.mjs": "export const reconcile = (tiki, { dryRun }) => ({ changes: dryRun ? [1, 2] : [] });",
    "packages/framework/scripts/invariants.mjs": 'export const checkInvariants = () => ({ violations: [{ invariant: "x", message: "broken" }] });',
  });
  const { failures, warnings } = await checkReleaseReadiness(path.join(root, ".tiki"), "2.0.0");
  assert.deepEqual(failures, ["reconcile drift: 2 active issue(s) have recorded≠derived state", "invariant x: broken"]);
  assert.ok(!warnings.some((w) => w.includes("skipped: Cannot find")));
  const quiet = checkout("2.0.0", {
    "packages/framework/scripts/reconcile-state.mjs": "export const reconcile = () => ({ changes: [] });",
    "packages/framework/scripts/invariants.mjs": "export const checkInvariants = () => ({ violations: [] });",
  });
  assert.equal((await checkReleaseReadiness(path.join(quiet, ".tiki"), "2.0.0")).ok, true);
});
