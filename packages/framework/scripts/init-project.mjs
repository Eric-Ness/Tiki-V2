#!/usr/bin/env node

/**
 * Initialize the current project for Tiki — the terminal counterpart of the
 * desktop's "Initialize Tiki here" (`init_tiki_project` in commands.rs).
 * `/tiki:init` runs it; it is also safe to run by hand.
 *
 *   .tiki/state.json      ← seeded only if absent (never overwritten)
 *   .tiki/config.json     ← default workflow config, only if absent
 *   .tiki/.framework-version ← stamped from .claude/tiki/scripts/.version
 *                           (plugin channel) or plugin.json (monorepo)
 *   .gitignore            ← Tiki's runtime files appended if missing (#307:
 *                           state.json and journal are machine-local, never
 *                           committed); an existing file is only appended to
 *
 * It does NOT register hooks: on the plugin channel the plugin delivers them,
 * on the copy channel install.js already wrote them, and a second registration
 * would run the reconciler twice. It does not run `git init` or touch GitHub;
 * the command prose checks git/gh and reports.
 *
 * Idempotent: a second run changes nothing and reports every item as present.
 *
 * Usage:
 *   node .claude/tiki/scripts/init-project.mjs [--project <dir>] [--dry-run] [--json]
 *
 * Prints one `TIKI-INIT:` summary line (plus the JSON report with --json).
 * Exit 0 on success (including "already initialized"), 1 on bad arguments or
 * a project path that is not a directory, 2 on an I/O failure.
 *
 * Node built-ins only.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Lines Tiki needs in a project's .gitignore. Mirrored by STARTER_GITIGNORE in
 * apps/desktop/src-tauri/src/fs_utils.rs (parity test: init-project.test.mjs).
 */
export const TIKI_GITIGNORE_LINES = Object.freeze([
  ".tiki/state.json",
  ".tiki/state.json.lock",
  ".tiki/journal.ndjson",
  ".tiki/insights/",
  ".tiki/backups/",
  ".tiki/*.broken.json",
]);

export const GITIGNORE_HEADER =
  "# Tiki: machine-local runtime state (never committed, #307). Plans, releases\n" +
  "# and research under .tiki/ ARE committed: they are the record of the work.";

export const FRESH_STATE = { schemaVersion: 1, activeWork: {} };

export const DEFAULT_CONFIG = Object.freeze({
  workflow: {
    tests: {
      enabled: true,
      command: null,
      runOnEachPhase: false,
      runBeforeShip: true,
      timeoutSeconds: 300,
    },
    autoHeal: {
      enabled: false,
      maxAttempts: 3,
      categories: ["build-error", "type-error", "test-failure", "lint-error"],
    },
    verification: {
      tdd: "preferred",
      checkTimeoutSeconds: 120,
    },
  },
});

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** Read the framework version this install ships, or null. */
function frameworkVersion(projectRoot) {
  const marker = path.join(projectRoot, ".claude", "tiki", "scripts", ".version");
  try {
    const v = fs.readFileSync(marker, "utf-8").trim();
    if (v) return v;
  } catch {
    /* not a plugin bootstrap */
  }
  for (const candidate of [
    path.join(__dirname, "..", ".claude-plugin", "plugin.json"),
    path.join(projectRoot, "packages", "framework", ".claude-plugin", "plugin.json"),
  ]) {
    try {
      const v = JSON.parse(fs.readFileSync(candidate, "utf-8")).version;
      if (typeof v === "string" && v) return v;
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Lines of TIKI_GITIGNORE_LINES that `text` does not already contain. */
export function missingGitignoreLines(text) {
  const have = new Set(
    String(text)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
  );
  return TIKI_GITIGNORE_LINES.filter((l) => !have.has(l));
}

function git(projectRoot, args) {
  const r = spawnSync("git", args, { cwd: projectRoot, encoding: "utf-8" });
  return { ok: r.status === 0, out: (r.stdout || "").trim() };
}

/**
 * Initialize `projectRoot`. Returns a report; writes nothing when dryRun.
 * Throws on I/O failure.
 */
export function initProject(projectRoot, { dryRun = false } = {}) {
  const root = path.resolve(projectRoot);
  const tiki = path.join(root, ".tiki");
  const report = { project: root, dryRun, items: {}, warnings: [] };
  const mark = (name, status) => (report.items[name] = status);

  // .tiki/state.json
  const stateFile = path.join(tiki, "state.json");
  if (fs.existsSync(stateFile)) mark("state", "present");
  else {
    if (!dryRun) writeAtomic(stateFile, JSON.stringify(FRESH_STATE, null, 2) + "\n");
    mark("state", "created");
  }

  // .tiki/config.json
  const configFile = path.join(tiki, "config.json");
  if (fs.existsSync(configFile)) mark("config", "present");
  else {
    if (!dryRun) writeAtomic(configFile, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n");
    mark("config", "created");
  }

  // .tiki/.framework-version
  const version = frameworkVersion(root);
  const versionFile = path.join(tiki, ".framework-version");
  let current = null;
  try {
    current = fs.readFileSync(versionFile, "utf-8").trim();
  } catch {
    current = null;
  }
  if (!version) mark("frameworkVersion", current ? "present" : "unknown");
  else if (current === version) mark("frameworkVersion", "present");
  else {
    if (!dryRun) writeAtomic(versionFile, version + "\n");
    mark("frameworkVersion", current ? "updated" : "created");
  }
  report.version = version || current;

  // .gitignore: append only what is missing, never rewrite the user's lines.
  const gitignore = path.join(root, ".gitignore");
  const existing = fs.existsSync(gitignore) ? fs.readFileSync(gitignore, "utf-8") : null;
  const missing = missingGitignoreLines(existing ?? "");
  if (missing.length === 0) mark("gitignore", "present");
  else {
    const block = `${GITIGNORE_HEADER}\n${missing.join("\n")}\n`;
    if (!dryRun) {
      if (existing === null) fs.writeFileSync(gitignore, block);
      else {
        const sep = existing === "" || existing.endsWith("\n") ? "" : "\n";
        fs.appendFileSync(gitignore, `${sep}\n${block}`);
      }
    }
    mark("gitignore", existing === null ? "created" : "updated");
    report.gitignoreAdded = missing;
  }

  // Read-only checks the command reports on.
  const inRepo = git(root, ["rev-parse", "--is-inside-work-tree"]);
  report.gitRepo = inRepo.ok && inRepo.out === "true";
  if (report.gitRepo) {
    const tracked = git(root, ["ls-files", "--", ".tiki/state.json", ".tiki/journal.ndjson"]);
    if (tracked.ok && tracked.out) {
      report.warnings.push(
        `tracked in git (should not be, #307): ${tracked.out.split(/\r?\n/).join(", ")}. ` +
          "Run: git rm --cached .tiki/state.json .tiki/journal.ndjson"
      );
    }
    const remote = git(root, ["remote", "get-url", "origin"]);
    report.origin = remote.ok ? remote.out : null;
    if (!report.origin) report.warnings.push("no 'origin' remote: Tiki works against GitHub issues, add one with gh repo create or git remote add");
  } else {
    report.warnings.push("not a git repository: run git init (Tiki commits, branches and ships through git)");
  }

  const scripts = path.join(root, ".claude", "tiki", "scripts", "state.mjs");
  report.scriptsInstalled = fs.existsSync(scripts);
  if (!report.scriptsInstalled) {
    report.warnings.push(
      "framework scripts are not in .claude/tiki/scripts/: restart Claude Code once (the plugin copies them on session start) or run install.js"
    );
  }

  report.status = Object.values(report.items).some((s) => s === "created" || s === "updated")
    ? "initialized"
    : "already-initialized";
  return report;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run" || a === "--json") args[a.slice(2)] = true;
    else if (a === "--project") args.project = argv[++i];
    else if (a.startsWith("--")) args.unknown = a;
    else args._.push(a);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.unknown) {
    process.stderr.write(`init-project.mjs: unknown option ${args.unknown}\n`);
    process.exit(1);
  }
  const project = path.resolve(args.project || process.cwd());
  if (!fs.existsSync(project) || !fs.statSync(project).isDirectory()) {
    process.stderr.write(`init-project.mjs: not a directory: ${project}\n`);
    process.exit(1);
  }
  let report;
  try {
    report = initProject(project, { dryRun: args["dry-run"] === true });
  } catch (e) {
    process.stderr.write(`init-project.mjs: ${e.message}\n`);
    process.exit(2);
  }
  const items = Object.entries(report.items)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  process.stdout.write(
    `TIKI-INIT: ${report.status} ${items} version=${report.version ?? "unknown"} git=${report.gitRepo ? "yes" : "no"}` +
      `${report.dryRun ? " [dry-run]" : ""}\n`
  );
  for (const w of report.warnings) process.stdout.write(`WARNING: ${w}\n`);
  if (args.json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

const invokedDirectly = (() => {
  try {
    return fs.realpathSync(process.argv[1] || "") === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) main();
