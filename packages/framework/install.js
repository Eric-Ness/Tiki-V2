#!/usr/bin/env node

/**
 * Tiki Framework Installer
 * Copies Tiki commands + scripts into a target project and registers the
 * reconciler hook, so the framework works outside the monorepo.
 *
 *   .claude/commands/tiki/*.md   ← slash commands (legacy v1 names removed, #303)
 *   .claude/tiki/scripts/*.mjs   ← state.mjs / reconcile-state.mjs / etc.
 *                                  (command bodies + the hook reference this path)
 *   .claude/settings.json        ← UserPromptSubmit invocation journal + Stop/SubagentStop
 *                                  reconciler hooks (Stop also detects dropped steps, #306)
 *                                  + PreToolUse test-lock hook (lock-hook.mjs, #314)
 *
 * This is the "desktop / dogfood copy-install" channel. The other channel is the
 * Claude Code plugin (packages/framework/.claude-plugin + hooks/hooks.json), which
 * reaches the scripts via ${CLAUDE_PLUGIN_ROOT}. Either way the reconciler runs.
 *
 * Installs into the current working directory when run as a script. Importing
 * this module runs nothing: tests call `install(projectRoot)` directly.
 */

import { existsSync, mkdirSync, cpSync, readdirSync, readFileSync, writeFileSync, realpathSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import {
  pruneLegacyCommands,
  findLegacyArtifacts,
  formatLegacyReport,
} from './scripts/legacy-files.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const COMMANDS_SOURCE = join(__dirname, 'commands');
const SCRIPTS_SOURCE = join(__dirname, 'scripts');
const PLUGIN_JSON = join(__dirname, '.claude-plugin', 'plugin.json');

// Hook commands. Project-relative so they resolve from the project root in any
// installed project (the desktop launches its terminal there). Stop also runs
// dropped-step detection (#306); SubagentStop must not (it ends mid-turn).
// Mirrored by `ensure_reconciler_hook` in apps/desktop/src-tauri/src/commands.rs.
const RECONCILE_CMD = 'node .claude/tiki/scripts/reconcile-state.mjs --quiet';
const PROMPT_HOOK_CMD = 'node .claude/tiki/scripts/prompt-hook.mjs';
// PreToolUse (#314): blocks Edit/Write to an executing issue's locked
// test-first files. `matcher` limits it to the file-editing tools.
const LOCK_HOOK_CMD = 'node .claude/tiki/scripts/lock-hook.mjs';
export const LOCK_HOOK_MATCHER = 'Edit|Write|MultiEdit|NotebookEdit';
export const HOOK_COMMANDS = {
  UserPromptSubmit: { cmd: PROMPT_HOOK_CMD, marker: 'prompt-hook.mjs' },
  PreToolUse: { cmd: LOCK_HOOK_CMD, marker: 'lock-hook.mjs', matcher: LOCK_HOOK_MATCHER },
  Stop: { cmd: `${RECONCILE_CMD} --detect-drops`, marker: 'reconcile-state.mjs' },
  SubagentStop: { cmd: RECONCILE_CMD, marker: 'reconcile-state.mjs' },
};

/** The command names (without `.md`) this framework version ships. */
export function currentCommandNames() {
  return readdirSync(COMMANDS_SOURCE)
    .filter((f) => f.endsWith('.md'))
    .map((f) => f.slice(0, -3));
}

/**
 * Ensure the Tiki hooks (UserPromptSubmit invocation journal, PreToolUse test
 * lock, Stop drop detection + reconciler, SubagentStop reconciler) exist in settings.json
 * without clobbering other settings or other hooks. Idempotent AND
 * migration-aware: any prior hook entry whose command mentions the same script
 * (e.g. an older path or flag set) is removed before the canonical entry is
 * re-added.
 */
export function ensureReconcilerHook(settingsFile) {
  let settings = {};
  if (existsSync(settingsFile)) {
    try {
      settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
    } catch {
      settings = {}; // unparseable — start fresh rather than fail the install
    }
  }
  if (typeof settings !== 'object' || settings === null) settings = {};
  settings.hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};

  for (const [event, { cmd, marker, matcher }] of Object.entries(HOOK_COMMANDS)) {
    const groups = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [];
    const cleaned = groups.filter((group) => {
      const inner = group && Array.isArray(group.hooks) ? group.hooks : [];
      return !inner.some(
        (h) => h && typeof h.command === 'string' && h.command.includes(marker),
      );
    });
    cleaned.push(
      matcher
        ? { matcher, hooks: [{ type: 'command', command: cmd }] }
        : { hooks: [{ type: 'command', command: cmd }] },
    );
    settings.hooks[event] = cleaned;
  }

  mkdirSync(dirname(settingsFile), { recursive: true });
  writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');
}

function copyDir(source, target, ext) {
  if (!existsSync(source)) {
    throw new Error(`source directory not found: ${source}`);
  }
  mkdirSync(target, { recursive: true });
  const files = readdirSync(source).filter((f) => f.endsWith(ext));
  for (const f of files) {
    cpSync(join(source, f), join(target, f));
  }
  return files.length;
}

/**
 * Install the framework into `projectRoot`. Returns
 * `{ commandCount, scriptCount, removedLegacy, legacy }`: `removedLegacy` lists
 * the legacy command files deleted, `legacy` is the leftover report after
 * cleanup (an orphaned `.tiki/state/current.json` is reported, never deleted).
 */
export function install(projectRoot, { log = () => {} } = {}) {
  const commandsTarget = join(projectRoot, '.claude', 'commands', 'tiki');
  const scriptsTarget = join(projectRoot, '.claude', 'tiki', 'scripts');
  const settingsFile = join(projectRoot, '.claude', 'settings.json');
  const tikiDir = join(projectRoot, '.tiki');

  const commandCount = copyDir(COMMANDS_SOURCE, commandsTarget, '.md');
  log(`  Installed ${commandCount} commands → ${commandsTarget}`);
  const scriptCount = copyDir(SCRIPTS_SOURCE, scriptsTarget, '.mjs');
  log(`  Installed ${scriptCount} scripts → ${scriptsTarget}`);

  // Remove command files Tiki shipped before but no longer ships (#303). Only
  // names on the explicit legacy list; a user's own files are never touched.
  const current = currentCommandNames();
  const removedLegacy = pruneLegacyCommands(commandsTarget, current);
  if (removedLegacy.length > 0) {
    log(`  Removed ${removedLegacy.length} legacy Tiki v1 command(s): ${removedLegacy.join(', ')}`);
  }

  // Register the reconciler hook (the enforcement that keeps pipeline state
  // correct even when an imperative transition is dropped — epic #244).
  ensureReconcilerHook(settingsFile);
  log(`  Registered Tiki hooks (UserPromptSubmit + PreToolUse + Stop + SubagentStop) in ${settingsFile}`);

  // Stamp the installed framework version so consumers (desktop app,
  // /tiki:version) can detect when commands are out of date.
  if (existsSync(PLUGIN_JSON)) {
    const { version } = JSON.parse(readFileSync(PLUGIN_JSON, 'utf8'));
    mkdirSync(tikiDir, { recursive: true });
    writeFileSync(join(tikiDir, '.framework-version'), version);
    log(`  Stamped: .tiki/.framework-version (${version})`);
  }

  const legacy = findLegacyArtifacts(projectRoot, current);
  if (legacy.orphanedStateView || legacy.legacyCommandFiles.length > 0) {
    for (const line of formatLegacyReport(legacy)) log(`  Warning: ${line}`);
  }

  return { commandCount, scriptCount, removedLegacy, legacy };
}

function main() {
  console.log('Installing Tiki framework...\n');
  let result;
  try {
    result = install(process.cwd(), { log: (line) => console.log(line) });
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
  console.log(`\nInstalled ${result.commandCount} commands.`);
  console.log('\nAvailable commands:');
  for (const name of currentCommandNames()) {
    console.log(`  /tiki:${name}`);
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(__filename);
  } catch {
    return false;
  }
}

if (invokedDirectly()) main();
