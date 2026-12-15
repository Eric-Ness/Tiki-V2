/**
 * update-framework.mjs (/tiki:update). Every external command goes through an
 * injected runner, so these tests fake `claude`, `gh` and `git` and never touch
 * the real plugin install. (A live run against a throwaway CLAUDE_CONFIG_DIR,
 * 1.1.0 -> 1.1.1 for both channels, was done by hand when this was built.)
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  compareVersions,
  latestVersion,
  findPlugin,
  updateFramework,
  summaryLine,
} from "../scripts/update-framework.mjs";

const temps = [];
after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

/** A fake plugin cache dir for one version, with the files the updater runs. */
function pluginDir(version) {
  const d = tmp(`tiki-plugin-${version}-`);
  fs.mkdirSync(path.join(d, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(d, "scripts", "bootstrap-scripts.mjs"), "");
  fs.writeFileSync(path.join(d, "install.js"), "");
  return d;
}

/**
 * Fake runner. `world` is mutable: a successful `claude plugin update` moves the
 * installed plugin to world.updateTo. Every call is recorded in world.calls.
 */
function fakeRun(world) {
  world.calls = [];
  return (cmd, args, opts = {}) => {
    const line = [path.basename(cmd), ...args].join(" ");
    world.calls.push({ line, cwd: opts.cwd });
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    const fail = (stderr = "boom") => ({ status: 1, stdout: "", stderr });
    if (cmd === "gh") return world.gh === undefined ? fail("gh: not found") : ok(world.gh + "\n");
    if (cmd === "git") return world.tags ? ok(world.tags) : fail();
    if (cmd === "claude") {
      if (world.noClaude) return { status: null, stdout: "", stderr: "ENOENT" };
      const sub = args.join(" ");
      if (sub === "plugin list --json") return ok(JSON.stringify(world.plugins ?? []));
      if (sub.startsWith("plugin marketplace update")) return world.marketplaceFails ? fail("network down") : ok();
      if (sub.startsWith("plugin update")) {
        if (world.updateFails) return fail("update refused");
        if (world.updateTo) {
          const p = world.plugins.find((x) => x.id === args[2]);
          p.version = world.updateTo.version;
          p.installPath = world.updateTo.installPath;
        }
        return ok();
      }
    }
    return ok(); // node <script>: the installers
  };
}

function project({ copy = false, scripts = null, framework = null } = {}) {
  const d = tmp("tiki-update-proj-");
  fs.mkdirSync(path.join(d, ".tiki"));
  if (copy) {
    fs.mkdirSync(path.join(d, ".claude", "commands", "tiki"), { recursive: true });
    fs.writeFileSync(path.join(d, ".claude", "commands", "tiki", "get.md"), "x");
  }
  if (scripts) {
    fs.mkdirSync(path.join(d, ".claude", "tiki", "scripts"), { recursive: true });
    fs.writeFileSync(path.join(d, ".claude", "tiki", "scripts", ".version"), scripts);
  }
  if (framework) fs.writeFileSync(path.join(d, ".tiki", ".framework-version"), framework);
  return d;
}

const plugin = (version, installPath, extra = {}) => ({ id: "tiki@tiki-v2", version, scope: "user", enabled: true, installPath, ...extra });

test("compareVersions handles v-prefixes and rejects garbage", () => {
  assert.equal(compareVersions("1.1.0", "v1.1.1"), -1);
  assert.equal(compareVersions("v1.10.0", "1.9.9"), 1);
  assert.equal(compareVersions("1.1.1", "1.1.1"), 0);
  assert.equal(compareVersions("unknown", "1.0.0"), null);
});

test("latest version: the GitHub release, else the highest v* tag", () => {
  assert.deepEqual(latestVersion(fakeRun({ gh: "v1.1.1" })), { version: "1.1.1", source: "gh" });
  const tags = ["a refs/tags/v0.9.0", "b refs/tags/v1.10.0", "c refs/tags/v1.2.0", "d refs/tags/nightly"].join("\n");
  assert.deepEqual(latestVersion(fakeRun({ tags })), { version: "1.10.0", source: "git" });
  assert.deepEqual(latestVersion(fakeRun({})), { version: null, source: null });
});

test("findPlugin picks the tiki plugin and ignores look-alikes", () => {
  const world = { plugins: [{ id: "tiki-extras@x", version: "9.0.0" }, plugin("1.1.0", "/p"), { id: "other@y" }] };
  assert.equal(findPlugin(fakeRun(world)).plugin.id, "tiki@tiki-v2");
  assert.equal(findPlugin(fakeRun({ noClaude: true })).claude, false);
});

test("not installed anywhere: says how to install, runs nothing", () => {
  const world = { gh: "v1.1.1", plugins: [] };
  const r = updateFramework(project(), { run: fakeRun(world) });
  assert.equal(r.status, "not-installed");
  assert.match(r.manual[0], /claude plugin install tiki@tiki-v2/);
  assert.ok(!world.calls.some((c) => /update/.test(c.line)));
});

test("already current: no steps", () => {
  const v = pluginDir("1.1.1");
  const world = { gh: "v1.1.1", plugins: [plugin("1.1.1", v)] };
  const r = updateFramework(project({ scripts: "1.1.1" }), { run: fakeRun(world) });
  assert.equal(r.status, "current");
  assert.deepEqual(r.steps, []);
  assert.match(summaryLine(r), /^TIKI-UPDATE: current latest=1\.1\.1 plugin=1\.1\.1 copy=none restart=no$/);
});

test("--check lists the steps and runs none of them", () => {
  const world = { gh: "v1.1.1", plugins: [plugin("1.1.0", pluginDir("1.1.0"))] };
  const r = updateFramework(project({ scripts: "1.1.0" }), { check: true, run: fakeRun(world) });
  assert.equal(r.status, "update-available");
  assert.deepEqual(r.steps.map((s) => s.label), ["refresh marketplace", "update plugin", "refresh project scripts"]);
  assert.ok(r.steps.every((s) => s.ran === false));
  assert.match(r.steps[2].command, /<updated plugin>\/scripts\/bootstrap-scripts\.mjs/, "not the old cache path");
  assert.ok(!world.calls.some((c) => /plugin (marketplace )?update/.test(c.line)), "nothing was updated");
});

test("plugin channel: updates the plugin, then refreshes the project's scripts from the NEW plugin", () => {
  const v110 = pluginDir("1.1.0");
  const v111 = pluginDir("1.1.1");
  const proj = project({ scripts: "1.1.0" });
  const world = { gh: "v1.1.1", plugins: [plugin("1.1.0", v110)], updateTo: { version: "1.1.1", installPath: v111 } };
  const r = updateFramework(proj, { run: fakeRun(world) });
  assert.equal(r.status, "updated", JSON.stringify(r.errors));
  assert.equal(r.restartNeeded, true);
  const lines = world.calls.map((c) => c.line);
  assert.ok(lines.includes("claude plugin marketplace update tiki-v2"));
  assert.ok(lines.includes("claude plugin update tiki@tiki-v2"));
  const boot = world.calls.find((c) => c.line.endsWith("bootstrap-scripts.mjs"));
  assert.ok(boot.line.includes(v111), "bootstrap runs from the updated plugin");
  assert.equal(boot.cwd, proj, "in the project");
  assert.match(summaryLine(r), /plugin=1\.1\.0->1\.1\.1 .*restart=yes/);
  assert.match(r.manual.join(), /Restart Claude Code/);
});

test("copy channel with the plugin present: re-runs the updated plugin's install.js in the project", () => {
  const v111 = pluginDir("1.1.1");
  const proj = project({ copy: true, framework: "1.1.0" });
  const world = { gh: "v1.1.1", plugins: [plugin("1.1.1", v111)] };
  const r = updateFramework(proj, { run: fakeRun(world) });
  assert.equal(r.status, "updated");
  const inst = world.calls.find((c) => c.line.endsWith("install.js"));
  assert.ok(inst && inst.line.includes(v111) && inst.cwd === proj);
  assert.ok(!world.calls.some((c) => c.line.includes("bootstrap-scripts")), "a copy install gets install.js, not the bootstrap");
});

test("copy channel without the plugin: points to the desktop, runs nothing", () => {
  const world = { gh: "v1.1.1", plugins: [] };
  const r = updateFramework(project({ copy: true, framework: "1.0.1" }), { run: fakeRun(world) });
  assert.equal(r.status, "manual");
  assert.match(r.manual.join(), /desktop app/);
  assert.deepEqual(r.steps, []);
});

test("a failed update step is reported and stops the steps after it", () => {
  const world = { gh: "v1.1.1", plugins: [plugin("1.1.0", pluginDir("1.1.0"))], marketplaceFails: true };
  const r = updateFramework(project({ scripts: "1.1.0" }), { run: fakeRun(world) });
  assert.equal(r.status, "failed");
  assert.match(r.errors[0], /refresh marketplace failed: network down/);
  assert.ok(!world.calls.some((c) => c.line === "claude plugin update tiki@tiki-v2"), "no plugin update after a failed refresh");
});

test("an update that does not reach the latest release is an error, not a silent success", () => {
  const v = pluginDir("1.1.0");
  const world = { gh: "v1.1.1", plugins: [plugin("1.1.0", v)], updateTo: { version: "1.1.0", installPath: v } };
  const r = updateFramework(project({ scripts: "1.1.0" }), { run: fakeRun(world) });
  assert.equal(r.status, "failed");
  assert.match(r.errors.join(), /still 1\.1\.0 after updating/);
});

test("a disabled plugin is named so the user can enable it", () => {
  const v = pluginDir("1.1.1");
  const world = { gh: "v1.1.1", plugins: [plugin("1.1.1", v, { enabled: false })] };
  const r = updateFramework(project({ scripts: "1.1.1" }), { run: fakeRun(world) });
  assert.match(r.manual.join(), /claude plugin enable tiki@tiki-v2/);
});
