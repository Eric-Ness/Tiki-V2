#!/usr/bin/env node

/**
 * Tiki v1 leftovers: detection and cleanup (#303).
 *
 * The installers copy command files into `.claude/commands/tiki/` but, before
 * #303, never deleted any. A project that once ran Tiki v1 therefore still has
 * the v1 commands (`/tiki:state`, `/tiki:whats-next`, `/tiki:resume`, ...),
 * and those read `.tiki/state/current.json`, a v1 file nothing in v2 writes.
 * The result looked like a v2 state bug (#303) but was stale v1 prose.
 *
 * LEGACY_COMMAND_NAMES is the explicit list of command names Tiki itself
 * shipped before and no longer ships. It is the single source of truth:
 *   - packages/framework/install.js imports it and deletes those files;
 *   - the desktop installer and doctor (apps/desktop/src-tauri/src/commands.rs)
 *     parse the block between the BEGIN/END markers below at compile time
 *     (include_str!), so keep one quoted name per line inside the markers;
 *   - this script's CLI reports leftovers for /tiki:version.
 * A user's own files in `.claude/commands/tiki/` are never touched: only these
 * names are, and never a name in the current command set.
 *
 * When a v2 command is retired, add its name here so installs clean it up.
 *
 * CLI (read-only, always exits 0):
 *   node .claude/tiki/scripts/legacy-files.mjs [--project <dir>] [--json]
 *
 * Node built-ins only.
 */

import { existsSync, lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

export const LEGACY_COMMAND_NAMES = Object.freeze([
  // LEGACY-COMMANDS-BEGIN
  'add-issue',
  'add-todo',
  'adr',
  'assess-code',
  'audit-plan',
  'changelog',
  'cleanup',
  'commit',
  'create-issues',
  'debug',
  'define-requirements',
  'discuss-phases',
  'get-issue',
  'heal',
  'hook-run',
  'knowledge',
  'list-todos',
  'map-codebase',
  'new-project',
  'pause',
  'pick-issue',
  'plan-issue',
  'redo-phase',
  'release-add',
  'release-new',
  'release-remove',
  'release-review',
  'release-ship',
  'release-status',
  'release-sync',
  'release-yolo',
  'resume',
  'review-issue',
  'review-queue',
  'roadmap',
  'skip-phase',
  'state',
  'test-creator',
  'update-claude',
  'update-tiki',
  'verify',
  'whats-next',
  // LEGACY-COMMANDS-END
]);

/** Project-relative path of the v1 state view that nothing in v2 writes. */
export const ORPHANED_STATE_VIEW = '.tiki/state/current.json';

/** Project-relative directory the copy installers write commands into. */
export const COMMANDS_DIR = '.claude/commands/tiki';

/**
 * Names (without `.md`) in `commandsDir` that are legacy Tiki commands and not
 * part of `currentNames`. Matching ignores case (Windows and macOS file systems
 * do too). Only regular files count. Returns actual on-disk file names, sorted.
 */
export function legacyCommandFiles(commandsDir, currentNames = []) {
  let entries;
  try {
    entries = readdirSync(commandsDir);
  } catch {
    return [];
  }
  const legacy = new Set(LEGACY_COMMAND_NAMES.map((n) => n.toLowerCase()));
  const current = new Set(currentNames.map((n) => n.replace(/\.md$/i, '').toLowerCase()));
  const out = [];
  for (const file of entries) {
    if (!/\.md$/i.test(file)) continue;
    const stem = file.slice(0, -3).toLowerCase();
    if (!legacy.has(stem) || current.has(stem)) continue;
    try {
      if (!lstatSync(join(commandsDir, file)).isFile()) continue;
    } catch {
      continue;
    }
    out.push(file);
  }
  return out.sort();
}

/**
 * Delete legacy command files from `commandsDir` (see legacyCommandFiles).
 * Returns the file names it removed. A file that cannot be deleted is skipped.
 */
export function pruneLegacyCommands(commandsDir, currentNames = []) {
  const removed = [];
  for (const file of legacyCommandFiles(commandsDir, currentNames)) {
    try {
      unlinkSync(join(commandsDir, file));
      removed.push(file);
    } catch {
      /* locked or vanished: leave it for the next install */
    }
  }
  return removed;
}

/**
 * Report v1 leftovers under `projectRoot`:
 *   legacyCommandFiles  project-relative, forward-slash paths of legacy commands
 *   orphanedStateView   whether `.tiki/state/current.json` exists
 */
export function findLegacyArtifacts(projectRoot, currentNames = []) {
  const commandsDir = join(projectRoot, ...COMMANDS_DIR.split('/'));
  return {
    legacyCommandFiles: legacyCommandFiles(commandsDir, currentNames).map(
      (f) => `${COMMANDS_DIR}/${f}`,
    ),
    orphanedStateView: existsSync(join(projectRoot, ...ORPHANED_STATE_VIEW.split('/'))),
  };
}

/** Human-readable report lines for the CLI and installer. */
export function formatLegacyReport(report) {
  const lines = [];
  const n = report.legacyCommandFiles.length;
  if (n > 0) {
    lines.push(
      `${n} legacy Tiki v1 command file(s) in ${COMMANDS_DIR}/ (not part of Tiki v2; ` +
        're-run the installer, or the desktop Update, to remove them):',
    );
    for (const f of report.legacyCommandFiles) lines.push(`  ${f}`);
  }
  if (report.orphanedStateView) {
    lines.push(
      `${ORPHANED_STATE_VIEW} is an orphaned Tiki v1 file: nothing in v2 reads or writes it ` +
        '(state lives in .tiki/state.json). Delete it once no v1 commands remain.',
    );
  }
  if (lines.length === 0) lines.push('No Tiki v1 leftovers found.');
  return lines;
}

function parseArgs(argv) {
  const args = { project: process.cwd(), json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--project' && argv[i + 1]) args.project = argv[++i];
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const report = findLegacyArtifacts(resolve(args.project));
  if (args.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(formatLegacyReport(report).join('\n') + '\n');
  }
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  try {
    main();
  } catch (e) {
    process.stderr.write(`tiki legacy-files: ${e?.message ?? e}\n`);
  }
  process.exitCode = 0;
}
