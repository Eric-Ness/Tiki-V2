/**
 * Regression fixture for the #303 secondary bug: with `history: {}` and an
 * unarchived plan, the reconciler bootstrapped already-shipped issues back
 * into activeWork "on every reconcile pass".
 *
 * Status after #304 (timestamp-aware guards) and #311 (removal tombstones):
 *   - plans older than the 14-day bootstrap window never come back (guard 4);
 *   - a cleanup through `state.mjs remove` sticks: the tombstone stops the
 *     next pass from bootstrapping the entry again (#311);
 *   - a plan for an issue that shipped within the last 14 days, with empty
 *     history and no archived plan, IS still bootstrapped on the first pass.
 *     Nothing in that tree says the issue shipped. The structural fix is
 *     #307's ship-finalize (history + archive written in one step), so that
 *     case is recorded below as a `todo` test rather than patched here.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { reconcile } from '../scripts/reconcile-state.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE = path.join(__dirname, '..', 'scripts', 'state.mjs');
const DAY = 24 * 60 * 60 * 1000;

const dirs = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

/** The tree from the #303 report: empty history, shipped plans left active. */
function fixture({ planAgeDays }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiki-303-'));
  dirs.push(dir);
  const tikiPath = path.join(dir, '.tiki');
  fs.mkdirSync(path.join(tikiPath, 'plans'), { recursive: true });
  fs.writeFileSync(
    path.join(tikiPath, 'state.json'),
    JSON.stringify({ schemaVersion: 1, activeWork: {}, history: {} }, null, 2),
  );
  const at = new Date(Date.now() - planAgeDays * DAY).toISOString();
  for (const n of [745, 746]) {
    fs.writeFileSync(
      path.join(tikiPath, 'plans', `issue-${n}.json`),
      JSON.stringify(
        {
          issue: { number: n, title: `Shipped issue ${n}` },
          createdAt: at,
          auditedAt: at,
          phases: [
            { number: 1, title: 'one', status: 'completed', completedAt: at },
            { number: 2, title: 'two', status: 'completed', completedAt: at },
          ],
        },
        null,
        2,
      ),
    );
  }
  // The v1 view from the report: frozen, unread by anything in v2.
  fs.mkdirSync(path.join(tikiPath, 'state'), { recursive: true });
  fs.writeFileSync(
    path.join(tikiPath, 'state', 'current.json'),
    JSON.stringify({ status: 'idle', lastCompletedIssue: 747, activeExecutions: [] }),
  );
  return tikiPath;
}

const activeIds = (tikiPath) =>
  Object.keys(JSON.parse(fs.readFileSync(path.join(tikiPath, 'state.json'), 'utf8')).activeWork).sort();

const noGh = () => null;

test('#303: shipped plans older than the bootstrap window are not resurrected', () => {
  const tikiPath = fixture({ planAgeDays: 60 });
  reconcile(tikiPath, { fetchIssueState: noGh });
  reconcile(tikiPath, { fetchIssueState: noGh });
  assert.deepEqual(activeIds(tikiPath), []);
});

test('#303: a cleanup through state.mjs remove sticks across reconcile passes (#311)', () => {
  const tikiPath = fixture({ planAgeDays: 2 });
  reconcile(tikiPath, { fetchIssueState: noGh });
  for (const id of activeIds(tikiPath)) {
    const r = spawnSync(process.execPath, [STATE, 'remove', id, '--tiki-path', tikiPath], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
  }
  reconcile(tikiPath, { fetchIssueState: noGh });
  reconcile(tikiPath, { fetchIssueState: noGh });
  assert.deepEqual(activeIds(tikiPath), [], 'removed entries must not come back');
});

test(
  '#303: a recently shipped plan with empty history is not resurrected',
  { todo: 'still reproduces after #304/#311; structural fix is #307 ship-finalize' },
  () => {
    const tikiPath = fixture({ planAgeDays: 2 });
    reconcile(tikiPath, { fetchIssueState: noGh });
    assert.deepEqual(activeIds(tikiPath), []);
  },
);

test('#303: the resurrection gap, pinned as it behaves today', () => {
  // Remove this test when #307 lands and the todo above passes.
  const tikiPath = fixture({ planAgeDays: 2 });
  reconcile(tikiPath, { fetchIssueState: noGh });
  assert.deepEqual(activeIds(tikiPath), ['issue:745', 'issue:746']);
});
