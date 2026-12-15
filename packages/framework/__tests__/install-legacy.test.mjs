/**
 * install.js legacy cleanup + the legacy-files.mjs check (#303).
 *
 * install.js used to copy commands without ever deleting any, so Tiki v1
 * commands (`/tiki:state`, `/tiki:whats-next`, ...) stayed in projects and kept
 * reading `.tiki/state/current.json`, a v1 file nothing in v2 writes. These
 * tests run the real installer against temp project dirs.
 *
 * Run: node --test packages/framework/__tests__/install-legacy.test.mjs
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { install, currentCommandNames, HOOK_COMMANDS } from '../install.js';
import {
  LEGACY_COMMAND_NAMES,
  findLegacyArtifacts,
  legacyCommandFiles,
} from '../scripts/legacy-files.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRAMEWORK = path.resolve(__dirname, '..');
const ROOT = path.resolve(FRAMEWORK, '..', '..');
const LEGACY_SCRIPT = path.join(FRAMEWORK, 'scripts', 'legacy-files.mjs');

const tmpDirs = [];
async function tmpProject() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tiki-install-'));
  tmpDirs.push(dir);
  return dir;
}
after(async () => {
  for (const d of tmpDirs) await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
});

function commandsDir(project) {
  return path.join(project, '.claude', 'commands', 'tiki');
}

function seed(project, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(project, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
}

test('legacy list is disjoint from the current command set', () => {
  const current = new Set(currentCommandNames());
  const clash = LEGACY_COMMAND_NAMES.filter((n) => current.has(n));
  assert.deepEqual(clash, [], 'a current command name must never be on the legacy list');
  assert.ok(LEGACY_COMMAND_NAMES.length > 0);
});

test('the v1 readers of state/current.json named in #303 are all on the legacy list', () => {
  for (const n of [
    'state', 'whats-next', 'resume', 'pause', 'redo-phase', 'skip-phase',
    'debug', 'heal', 'commit', 'audit-plan', 'discuss-phases', 'release-yolo',
  ]) {
    assert.ok(LEGACY_COMMAND_NAMES.includes(n), `${n} must be on the legacy list`);
  }
});

test('install removes legacy v1 command files and keeps the user\'s own files', async () => {
  const project = await tmpProject();
  seed(project, {
    '.claude/commands/tiki/state.md': 'v1 state',
    '.claude/commands/tiki/whats-next.md': 'v1 whats-next',
    '.claude/commands/tiki/Release-Yolo.md': 'v1, odd case',
    '.claude/commands/tiki/my-custom.md': 'mine',
    '.claude/commands/tiki/notes.txt': 'not a command',
    '.claude/commands/other/state.md': 'another namespace, never touched',
  });

  const result = install(project);

  const left = fs.readdirSync(commandsDir(project)).sort();
  assert.deepEqual(result.removedLegacy.sort(), ['Release-Yolo.md', 'state.md', 'whats-next.md']);
  for (const gone of ['state.md', 'whats-next.md', 'Release-Yolo.md']) {
    assert.ok(!left.includes(gone), `${gone} must be removed`);
  }
  assert.ok(left.includes('my-custom.md'), 'a user file must survive');
  assert.ok(left.includes('notes.txt'), 'non-command files must survive');
  for (const name of currentCommandNames()) {
    assert.ok(left.includes(`${name}.md`), `${name}.md must be installed`);
  }
  assert.ok(
    fs.existsSync(path.join(project, '.claude', 'commands', 'other', 'state.md')),
    'only .claude/commands/tiki/ is cleaned',
  );
  assert.deepEqual(result.legacy.legacyCommandFiles, []);
});

test('install never deletes a current command even if it were on the legacy list', async () => {
  const project = await tmpProject();
  const dir = commandsDir(project);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.md'), 'x');
  // Pretend `state` is current: legacyCommandFiles must exclude it.
  assert.deepEqual(legacyCommandFiles(dir, ['state']), []);
  assert.deepEqual(legacyCommandFiles(dir, []), ['state.md']);
});

test('install reports, but never deletes, an orphaned .tiki/state/current.json', async () => {
  const project = await tmpProject();
  seed(project, { '.tiki/state/current.json': '{"status":"idle"}' });
  const lines = [];
  const result = install(project, { log: (l) => lines.push(l) });
  assert.equal(result.legacy.orphanedStateView, true);
  assert.ok(fs.existsSync(path.join(project, '.tiki', 'state', 'current.json')));
  assert.ok(lines.some((l) => l.includes('.tiki/state/current.json')), 'install must warn about it');
});

test('install is idempotent and registers every Tiki hook (with its matcher)', async () => {
  const project = await tmpProject();
  install(project);
  install(project);
  const settings = JSON.parse(fs.readFileSync(path.join(project, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(Object.keys(HOOK_COMMANDS).sort(), ['PreToolUse', 'Stop', 'SubagentStop', 'UserPromptSubmit']);
  for (const [event, { cmd, matcher }] of Object.entries(HOOK_COMMANDS)) {
    const groups = settings.hooks[event];
    assert.equal(groups.length, 1, `${event} must have exactly one Tiki group`);
    assert.equal(groups[0].hooks[0].command, cmd);
    assert.equal(groups[0].matcher, matcher, `${event} matcher`);
  }
});

test('importing install.js does not install into the cwd', () => {
  // The import at the top of this file already ran; it must not have written
  // anything into the test runner's cwd.
  const r = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(new URL('../install.js', import.meta.url).href)})`],
    { cwd: os.tmpdir(), encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('findLegacyArtifacts reports forward-slash paths and the orphaned state view', async () => {
  const project = await tmpProject();
  seed(project, {
    '.claude/commands/tiki/resume.md': 'v1',
    '.claude/commands/tiki/get.md': 'current',
    '.tiki/state/current.json': '{}',
  });
  assert.deepEqual(findLegacyArtifacts(project, currentCommandNames()), {
    legacyCommandFiles: ['.claude/commands/tiki/resume.md'],
    orphanedStateView: true,
  });
});

test('legacy-files.mjs CLI reports leftovers as JSON and always exits 0', async () => {
  const project = await tmpProject();
  seed(project, { '.claude/commands/tiki/heal.md': 'v1', '.tiki/state/current.json': '{}' });
  const r = spawnSync(process.execPath, [LEGACY_SCRIPT, '--project', project, '--json'], {
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    legacyCommandFiles: ['.claude/commands/tiki/heal.md'],
    orphanedStateView: true,
  });

  const clean = await tmpProject();
  const text = spawnSync(process.execPath, [LEGACY_SCRIPT, '--project', clean], { encoding: 'utf8' });
  assert.equal(text.status, 0);
  assert.match(text.stdout, /No Tiki v1 leftovers found/);
});

test('/tiki:version runs the legacy check', () => {
  const body = fs.readFileSync(path.join(FRAMEWORK, 'commands', 'version.md'), 'utf8');
  assert.match(body, /node \.claude\/tiki\/scripts\/legacy-files\.mjs/);
});

test('this repo has no legacy command files installed', () => {
  assert.deepEqual(findLegacyArtifacts(ROOT, currentCommandNames()).legacyCommandFiles, []);
});

test('HOOK_COMMANDS match the repo .claude/settings.json (the desktop installer pins the same file)', () => {
  const settings = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude', 'settings.json'), 'utf8'));
  for (const [event, { cmd, matcher }] of Object.entries(HOOK_COMMANDS)) {
    const group = (settings.hooks?.[event] ?? []).find((g) => (g.hooks ?? []).some((h) => h.command === cmd));
    assert.ok(group, `${event} must run \`${cmd}\` in .claude/settings.json`);
    assert.equal(group.matcher, matcher, `${event} matcher in .claude/settings.json`);
  }
});
