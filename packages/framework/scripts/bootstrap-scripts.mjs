#!/usr/bin/env node

/**
 * Tiki plugin-channel script bootstrap (SessionStart hook) — Fix A for #268.
 *
 * Command bodies hardcode `node .claude/tiki/scripts/state.mjs`, which exists on
 * copy-installs (install.js puts it there) but NOT on plugin-only installs:
 * `${CLAUDE_PLUGIN_ROOT}` expands only inside hook commands, never inside slash
 * command markdown bodies. This script closes that gap. It runs as a plugin
 * SessionStart hook (see hooks/hooks.json) and copies the plugin's scripts into
 * the project at the path the command bodies expect:
 *
 *   .claude/tiki/scripts/*.mjs   ← every sibling .mjs of this file (including itself)
 *   .claude/tiki/scripts/.version ← idempotency marker (plugin version)
 *
 * "The project" is the root, not the folder the session is in: a session started
 * or resumed in a subfolder must not get its own .claude/ there. See
 * findProjectRoot. Command bodies use a path relative to the session's folder, so
 * in a subfolder the hook prints where to run them from (SessionStart stdout
 * reaches Claude as context).
 *
 * Hard constraints (a SessionStart hook fires in EVERY project the user opens,
 * Tiki or not):
 *   - NEVER create `.tiki/` as a side effect. `.tiki/.framework-version` is
 *     stamped only if `.tiki/` already exists. Creating `.claude/tiki/scripts/`
 *     is fine — that's the install target.
 *   - NEVER exit non-zero. A failing SessionStart hook breaks every session in
 *     every project. Any degraded condition (missing plugin.json, copy error)
 *     prints a warning to stderr and exits 0.
 *   - Silent no-op (no output at all) when `.version` already matches the
 *     plugin version, so healthy sessions see zero noise. One exception: the
 *     run-from-the-root line, in a subfolder of a project that has .tiki/.
 *   - Does NOT touch `.claude/settings.json` — on the plugin channel the
 *     reconciler hook is already delivered via hooks/hooks.json.
 *
 * This is the plugin-channel counterpart of install.js (the desktop/dogfood
 * copy-install channel). Node built-ins only.
 */

import { existsSync, mkdirSync, copyFileSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

function warn(msg) {
  process.stderr.write(`tiki bootstrap: ${msg}\n`);
}

/** `start` or its nearest parent holding `entry`; the home folder never counts as a parent. */
function nearestWith(entry, start) {
  const home = resolve(homedir());
  for (let dir = start; ; dir = dirname(dir)) {
    if ((dir === start || dir !== home) && existsSync(join(dir, entry))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/**
 * The folder that gets .claude/tiki/scripts/. Starts from CLAUDE_PROJECT_DIR
 * (set for hooks: where the session began, unaffected by a later `cd`), else
 * the cwd. `.git` first, as in state.mjs resolveTikiPath, then `.tiki` for a
 * project without git, else the start folder itself. A linked worktree (`.git`
 * file) is its own root here: commands run inside it.
 */
function findProjectRoot() {
  const fromEnv = process.env.CLAUDE_PROJECT_DIR;
  const start = resolve(fromEnv && existsSync(fromEnv) ? fromEnv : process.cwd());
  return nearestWith('.git', start) ?? nearestWith('.tiki', start) ?? start;
}

function bootstrap() {
  const root = findProjectRoot();
  const hasTiki = existsSync(join(root, '.tiki'));
  // Real paths: Windows can spell one folder as c:\x and C:\x.
  const inSubfolder = realpathSync.native(process.cwd()) !== realpathSync.native(root);
  const hint = () => {
    if (inSubfolder) {
      process.stdout.write(`tiki: this session is not in the project root. Run .claude/tiki/scripts/ commands from ${root}\n`);
    }
  };

  // This file lives in the plugin's scripts/ dir (identical layout in the
  // monorepo: packages/framework/scripts/). Plugin root is its parent.
  const scriptsSource = dirname(fileURLToPath(import.meta.url));
  const pluginRoot = dirname(scriptsSource);

  // Plugin version drives the idempotency marker. Tolerate absence/garbage —
  // we still deliver the scripts, just with a degraded marker value.
  let version = null;
  try {
    const pluginJson = join(pluginRoot, '.claude-plugin', 'plugin.json');
    version = JSON.parse(readFileSync(pluginJson, 'utf8')).version ?? null;
  } catch {
    /* fall through to the degraded warning below */
  }
  if (typeof version !== 'string' || version.length === 0) {
    warn('could not read plugin version from .claude-plugin/plugin.json — installing anyway');
    version = 'unknown';
  }

  const target = join(root, '.claude', 'tiki', 'scripts');
  const marker = join(target, '.version');

  // Idempotency: skip silently (no output) when already installed at this version.
  if (existsSync(marker) && readFileSync(marker, 'utf8') === version) {
    if (hasTiki) hint();
    return;
  }

  mkdirSync(target, { recursive: true });
  for (const f of readdirSync(scriptsSource).filter((f) => f.endsWith('.mjs'))) {
    copyFileSync(join(scriptsSource, f), join(target, f));
  }
  writeFileSync(marker, version);
  process.stdout.write(`tiki: installed framework scripts -> .claude/tiki/scripts/ (v${version})\n`);
  hint();

  // Stamp the framework version for consumers (desktop app, /tiki:version) —
  // but ONLY if the project already has a .tiki/ dir. Never create .tiki/ here.
  if (hasTiki) {
    // No trailing newline — matches install.js.
    writeFileSync(join(root, '.tiki', '.framework-version'), version);
  }
}

try {
  bootstrap();
} catch (e) {
  // SessionStart must never fail the session — warn and exit 0.
  warn(`failed: ${e && e.message ? e.message : String(e)}`);
}
process.exitCode = 0;
