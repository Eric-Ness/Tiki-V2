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
 *
 * Update (integration of #307 + #313/#303): new ships can't produce the tree
 * (ship-finalize is atomic), and for trees left by the old ship order the
 * reconciler now asks GitHub before bootstrapping: CLOSED means shipped, so the
 * candidate is tombstoned instead of resurrected (bootstrap guard 7).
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

test('#303: a recently shipped plan with empty history is not resurrected when GitHub says CLOSED', () => {
  const tikiPath = fixture({ planAgeDays: 2 });
  let calls = 0;
  const closed = () => {
    calls++;
    return 'CLOSED';
  };
  const r = reconcile(tikiPath, { fetchIssueState: closed });
  assert.deepEqual(activeIds(tikiPath), []);
  assert.ok(r.changes.every((c) => /closed on GitHub/.test(c.action)), JSON.stringify(r.changes));
  // The tombstone means later passes don't ask GitHub again.
  const before = calls;
  reconcile(tikiPath, { fetchIssueState: closed });
  assert.equal(calls, before, 'second pass must not call gh for tombstoned candidates');
  assert.deepEqual(activeIds(tikiPath), []);
});

test('#303: an OPEN issue with a fresh orphan plan is still bootstrapped (dropped GET)', () => {
  const tikiPath = fixture({ planAgeDays: 2 });
  reconcile(tikiPath, { fetchIssueState: () => 'OPEN' });
  assert.deepEqual(activeIds(tikiPath), ['issue:745', 'issue:746']);
});

test('#303: offline (no GitHub answer) keeps the old bootstrap behaviour', () => {
  // Going forward #307 ship-finalize writes history + archive atomically, so
  // this tree can no longer be produced by /tiki:ship; it only exists in
  // projects shipped with the old order, which need gh to tell.
  const tikiPath = fixture({ planAgeDays: 2 });
  reconcile(tikiPath, { fetchIssueState: noGh });
  assert.deepEqual(activeIds(tikiPath), ['issue:745', 'issue:746']);
});
