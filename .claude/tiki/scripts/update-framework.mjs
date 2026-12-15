#!/usr/bin/env node

/**
 * Update the Tiki framework from the terminal: `/tiki:update` runs it.
 *
 * Tiki reaches a project through up to two channels, and this script updates
 * whichever are present:
 *
 *   plugin  `claude plugin install tiki@tiki-v2`: commands + hooks live in the
 *           Claude Code plugin cache; bootstrap-scripts.mjs (SessionStart) copies
 *           the scripts into .claude/tiki/scripts/ when the plugin version changes.
 *           Updated with `claude plugin marketplace update <mkt>` +
 *           `claude plugin update <id>`, then the new plugin's
 *           bootstrap-scripts.mjs is run here so the project's scripts are
 *           current at once instead of at the next session.
 *   copy    install.js (desktop "Update" badge, or a clone): commands copied into
 *           .claude/commands/tiki/, hooks in .claude/settings.json. Updated by
 *           running install.js from the (updated) plugin cache when there is one;
 *           otherwise the user updates from the desktop.
 *
 * The latest version is the latest GitHub release (`gh api`, falling back to
 * `git ls-remote --tags`). Claude Code loads commands at session start, so a
 * restart is needed before updated commands take effect: the report says so.
 *
 * Usage:
 *   node .claude/tiki/scripts/update-framework.mjs [--check] [--json] [--project <dir>]
 *
 *   --check   report only: what is installed, what is latest, what would run
 *
 * Prints one `TIKI-UPDATE:` summary line (plus the JSON report with --json).
 * Exit 0 when everything is current or was updated (also for --check), 1 when
 * an update step failed, 2 on bad arguments.
 *
 * Every external command goes through one injected runner, so tests replace
 * `claude`, `gh` and `git` without touching the user's real install. Node
 * built-ins only.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const REPO = "Eric-Ness/Tiki-V2";
export const PLUGIN_NAME = "tiki";
const SAFE_ID = /^[\w.-]+@[\w.-]+$/;

/** Default runner: spawn a command, never throw. Returns {status, stdout, stderr}. */
export function defaultRun(cmd, args, { cwd } = {}) {
  // `claude` and `gh` may be .cmd shims on Windows, which only a shell can run.
  // An absolute path (node itself) runs directly: through cmd.exe a space in
  // "C:\Program Files\..." would split it. Every argument is a fixed string, a
  // SAFE_ID-matched plugin id, or a path we built.
  const shell = process.platform === "win32" && !path.isAbsolute(cmd);
  const quoted = shell ? args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)) : args;
  const r = spawnSync(cmd, quoted, { cwd, encoding: "utf-8", shell, timeout: 300_000, windowsHide: true });
  return {
    status: r.error ? null : r.status,
    stdout: r.stdout || "",
    stderr: r.stderr || (r.error ? String(r.error.message) : ""),
  };
}

/** Compare dotted versions ("v1.2.3" ok). Returns -1, 0, 1; null if either is unparseable. */
export function compareVersions(a, b) {
  const parse = (v) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? "").trim());
    return m ? m.slice(1).map(Number) : null;
  };
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

const strip = (v) => (v == null ? null : String(v).trim().replace(/^v/, ""));

/** Latest released version: GitHub releases/latest, else the highest v* tag. */
export function latestVersion(run) {
  const gh = run("gh", ["api", `repos/${REPO}/releases/latest`, "--jq", ".tag_name"]);
  if (gh.status === 0 && compareVersions(gh.stdout.trim(), "0.0.0") !== null) {
    return { version: strip(gh.stdout), source: "gh" };
  }
  const git = run("git", ["ls-remote", "--tags", "--refs", `https://github.com/${REPO}.git`]);
  if (git.status === 0) {
    const tags = [...git.stdout.matchAll(/refs\/tags\/(v?\d+\.\d+\.\d+)\s*$/gm)].map((m) => m[1]);
    tags.sort((p, q) => compareVersions(q, p));
    if (tags.length) return { version: strip(tags[0]), source: "git" };
  }
  return { version: null, source: null };
}

/** The installed Tiki plugin from `claude plugin list --json`, or why there is none. */
export function findPlugin(run) {
  const r = run("claude", ["plugin", "list", "--json"]);
  if (r.status !== 0) return { plugin: null, claude: false };
  let list;
  try {
    list = JSON.parse(r.stdout);
  } catch {
    return { plugin: null, claude: true };
  }
  const hits = (Array.isArray(list) ? list : []).filter(
    (p) => typeof p?.id === "string" && p.id.split("@")[0] === PLUGIN_NAME && SAFE_ID.test(p.id),
  );
  // Prefer an enabled entry, then the highest version.
  hits.sort((a, b) => Number(!!b.enabled) - Number(!!a.enabled) || (compareVersions(b.version, a.version) ?? 0));
  const p = hits[0];
  if (!p) return { plugin: null, claude: true };
  return {
    claude: true,
    plugin: {
      id: p.id,
      marketplace: p.id.split("@")[1],
      version: strip(p.version),
      scope: p.scope ?? null,
      enabled: p.enabled !== false,
      installPath: p.installPath ?? null,
    },
  };
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf-8").trim();
  } catch {
    return null;
  }
}

/** What the project itself holds: copied commands, delivered scripts, the stamped version. */
export function projectInstall(projectRoot) {
  const cmdDir = path.join(projectRoot, ".claude", "commands", "tiki");
  let commandFiles = [];
  try {
    commandFiles = fs.readdirSync(cmdDir).filter((f) => f.endsWith(".md"));
  } catch {
    /* no copy install */
  }
  return {
    copyInstall: commandFiles.length > 0,
    commandCount: commandFiles.length,
    // Written only by bootstrap-scripts.mjs: the plugin version whose scripts are here.
    scriptsVersion: strip(readText(path.join(projectRoot, ".claude", "tiki", "scripts", ".version"))),
    frameworkVersion: strip(readText(path.join(projectRoot, ".tiki", ".framework-version"))),
    hasTiki: fs.existsSync(path.join(projectRoot, ".tiki")),
  };
}

/**
 * Work out and (unless check) run the update. Pure apart from `run` and the
 * project files the plugin's own installers write.
 */
export function updateFramework(projectRoot, { check = false, run = defaultRun } = {}) {
  const report = {
    project: projectRoot,
    latest: null,
    latestSource: null,
    plugin: null,
    claudeCli: false,
    local: null,
    steps: [],
    manual: [],
    errors: [],
    restartNeeded: false,
    status: "current",
  };
  const latest = latestVersion(run);
  report.latest = latest.version;
  report.latestSource = latest.source;
  const found = findPlugin(run);
  report.claudeCli = found.claude;
  report.plugin = found.plugin;
  report.local = projectInstall(projectRoot);
  const proj = report.local;

  const behind = (v) => {
    if (!report.latest) return true; // unknown latest: let the plugin manager decide
    const c = compareVersions(v, report.latest);
    return c === null || c < 0;
  };

  const step = (label, cmd, args, opts) => {
    const entry = { label, command: [cmd, ...args].join(" "), ran: !check };
    report.steps.push(entry);
    if (check) return true;
    const r = run(cmd, args, opts);
    entry.status = r.status;
    if (r.status !== 0) {
      entry.error = (r.stderr || r.stdout).trim().split("\n").slice(-5).join("\n");
      report.errors.push(`${label} failed: ${entry.error || `exit ${r.status}`}`);
      return false;
    }
    return true;
  };

  if (!report.plugin && !proj.copyInstall) {
    report.status = "not-installed";
    report.manual.push(
      found.claude
        ? `Tiki is not installed here. Install the plugin: claude plugin marketplace add ${REPO} && claude plugin install tiki@tiki-v2`
        : "Tiki is not installed here and the claude CLI was not found on PATH.",
    );
    return report;
  }

  // 1. Plugin channel.
  let pluginPath = report.plugin?.installPath ?? null;
  const pluginWillUpdate = !!report.plugin && behind(report.plugin.version);
  if (report.plugin) {
    if (!report.plugin.enabled) {
      report.manual.push(`The ${report.plugin.id} plugin is disabled: claude plugin enable ${report.plugin.id}`);
    }
    if (behind(report.plugin.version)) {
      const ok =
        step("refresh marketplace", "claude", ["plugin", "marketplace", "update", report.plugin.marketplace]) &&
        step("update plugin", "claude", ["plugin", "update", report.plugin.id]);
      if (ok && !check) {
        const after = findPlugin(run).plugin;
        if (after) {
          report.plugin.previousVersion = report.plugin.version;
          report.plugin.version = after.version;
          pluginPath = after.installPath ?? pluginPath;
          if (after.version !== report.plugin.previousVersion) report.restartNeeded = true;
        }
        if (report.latest && behind(report.plugin.version)) {
          report.errors.push(
            `plugin is still ${report.plugin.version} after updating (latest release is ${report.latest}): the marketplace may not have the release yet`,
          );
        }
      }
    }
  }

  // In --check the later steps would run from the UPDATED plugin, whose path is
  // not known yet: show a placeholder rather than the old cache path.
  const pluginFile = (...p) =>
    check && pluginWillUpdate ? null : pluginPath ? path.join(pluginPath, ...p) : null;
  const exists = (f) => f && fs.existsSync(f);
  // The version the project's scripts should end at: in --check, the release the
  // plugin would be updated to; after an update, the plugin's actual version.
  const target =
    check && report.plugin && behind(report.plugin.version) && report.latest
      ? report.latest
      : (report.plugin?.version ?? report.latest);

  // 2. Project scripts delivered by the plugin: refresh now, not at the next session.
  if (report.plugin && !proj.copyInstall && proj.scriptsVersion !== target) {
    const boot = pluginFile("scripts", "bootstrap-scripts.mjs");
    if (exists(boot) || check) {
      step("refresh project scripts", process.execPath, [boot ?? "<updated plugin>/scripts/bootstrap-scripts.mjs"], { cwd: projectRoot });
    } else {
      report.manual.push("Restart Claude Code: the plugin copies its scripts into .claude/tiki/scripts/ at session start.");
    }
  }

  // 3. Copy channel.
  if (proj.copyInstall && behind(proj.frameworkVersion ?? proj.scriptsVersion)) {
    const installer = pluginFile("install.js");
    if (exists(installer) || (check && report.plugin)) {
      if (step("re-run the copy installer", process.execPath, [installer ?? "<updated plugin>/install.js"], { cwd: projectRoot })) {
        if (!check) report.restartNeeded = true;
      }
    } else {
      report.manual.push(
        "This project has a copy install (.claude/commands/tiki/). Update it from the Tiki desktop app (the Update badge on the project card), or run `node packages/framework/install.js` here from a clone of " +
          REPO +
          ".",
      );
    }
  }

  if (!check && report.steps.length) report.local = projectInstall(projectRoot);
  if (report.errors.length) report.status = "failed";
  else if (check) report.status = report.steps.length ? "update-available" : report.manual.length ? "manual" : "current";
  else report.status = report.steps.length ? "updated" : report.manual.length ? "manual" : "current";
  if (report.restartNeeded) {
    report.manual.push("Restart Claude Code: commands are loaded at session start, so the updated /tiki:* commands take effect in a new session.");
  }
  return report;
}

export function summaryLine(r) {
  const plugin = r.plugin
    ? `plugin=${r.plugin.previousVersion && r.plugin.previousVersion !== r.plugin.version ? `${r.plugin.previousVersion}->` : ""}${r.plugin.version ?? "?"}`
    : "plugin=none";
  const copy = r.local?.copyInstall ? `copy=${r.local.frameworkVersion ?? "?"}` : "copy=none";
  return `TIKI-UPDATE: ${r.status} latest=${r.latest ?? "unknown"} ${plugin} ${copy} restart=${r.restartNeeded ? "yes" : "no"}`;
}

function main(argv) {
  let check = false;
  let json = false;
  let project = process.cwd();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") check = true;
    else if (a === "--json") json = true;
    else if (a === "--project") project = argv[++i];
    else {
      process.stderr.write(`update-framework.mjs: unknown argument ${a}\n`);
      process.exit(2);
    }
  }
  if (!project || !fs.existsSync(project) || !fs.statSync(project).isDirectory()) {
    process.stderr.write(`update-framework.mjs: not a directory: ${project}\n`);
    process.exit(2);
  }
  const report = updateFramework(path.resolve(project), { check });
  if (json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  else {
    for (const s of report.steps) {
      process.stdout.write(`${s.ran ? (s.status === 0 ? "ran" : "FAILED") : "would run"}: ${s.label}: ${s.command}\n`);
    }
    for (const m of report.manual) process.stdout.write(`note: ${m}\n`);
    for (const e of report.errors) process.stdout.write(`error: ${e}\n`);
  }
  process.stdout.write(summaryLine(report) + "\n");
  process.exit(report.status === "failed" ? 1 : 0);
}

const isMain = (() => {
  try {
    return fs.realpathSync(process.argv[1] || "") === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) main(process.argv.slice(2));
