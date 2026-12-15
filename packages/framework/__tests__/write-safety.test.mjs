/**
 * #311: state writers use unique temp names, retry the rename on transient
 * Windows errors, and Remove leaves a tombstone the reconciler honours.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  writeStateAtomic,
  tmpPathFor,
  renameWithRetry,
  addRemovalTombstone,
} from "../scripts/state.mjs";
import { reconcile, removedAfter, findBootstrapCandidates } from "../scripts/reconcile-state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_MJS = path.join(__dirname, "..", "scripts", "state.mjs");

function tmpTiki() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiki-write-safety-"));
  const tikiPath = path.join(dir, ".tiki");
  fs.mkdirSync(path.join(tikiPath, "plans"), { recursive: true });
  return tikiPath;
}

const readState = (tikiPath) =>
  JSON.parse(fs.readFileSync(path.join(tikiPath, "state.json"), "utf-8"));
const tmpLeftovers = (tikiPath) => fs.readdirSync(tikiPath).filter((f) => f.endsWith(".tmp"));
const errno = (code) => Object.assign(new Error(`${code}: simulated`), { code });
const isoAgo = (ms) => new Date(Date.now() - ms).toISOString();
const HOUR = 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Unique temp names
// ---------------------------------------------------------------------------

test("tmpPathFor gives every call its own .tmp name next to the target", () => {
  const target = path.join("x", ".tiki", "state.json");
  const a = tmpPathFor(target);
  const b = tmpPathFor(target);
  assert.notEqual(a, b);
  for (const p of [a, b]) {
    assert.notEqual(p, `${target}.tmp`, "the old shared name is gone");
    assert.ok(p.startsWith(`${target}.`), p);
    assert.ok(p.endsWith(".tmp"), "the desktop watcher ignores *.tmp");
    assert.ok(p.includes(String(process.pid)), "the pid separates processes");
  }
});

test("two writeStateAtomic calls use different temp files", () => {
  const tikiPath = tmpTiki();
  const seen = [];
  const renameSync = (from, to) => {
    seen.push(from);
    fs.renameSync(from, to);
  };
  writeStateAtomic(tikiPath, { schemaVersion: 1, activeWork: {} }, { renameSync });
  writeStateAtomic(tikiPath, { schemaVersion: 1, activeWork: { a: 1 } }, { renameSync });
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1]);
  assert.deepEqual(readState(tikiPath).activeWork, { a: 1 });
  assert.deepEqual(tmpLeftovers(tikiPath), []);
});

// ---------------------------------------------------------------------------
// EPERM / EBUSY retry
// ---------------------------------------------------------------------------

test("writeStateAtomic retries a rename that fails with EPERM, then succeeds", () => {
  const tikiPath = tmpTiki();
  let calls = 0;
  const sleeps = [];
  const renameSync = (from, to) => {
    calls += 1;
    if (calls <= 2) throw errno(calls === 1 ? "EPERM" : "EBUSY");
    fs.renameSync(from, to);
  };
  writeStateAtomic(
    tikiPath,
    { schemaVersion: 1, activeWork: {}, history: { ok: true } },
    { renameSync, sleep: (ms) => sleeps.push(ms) }
  );
  assert.equal(calls, 3, "two injected failures, then the real rename");
  assert.deepEqual(sleeps, [10, 20], "backs off between attempts");
  assert.deepEqual(readState(tikiPath).history, { ok: true });
  assert.deepEqual(tmpLeftovers(tikiPath), []);
});

test("renameWithRetry does not retry errors that are not transient", () => {
  let calls = 0;
  assert.throws(
    () =>
      renameWithRetry("a", "b", {
        renameSync: () => {
          calls += 1;
          throw errno("ENOENT");
        },
        sleep: () => {},
      }),
    /ENOENT/
  );
  assert.equal(calls, 1);
});

test("renameWithRetry gives up after its backoff schedule", () => {
  let calls = 0;
  const sleeps = [];
  assert.throws(
    () =>
      renameWithRetry("a", "b", {
        renameSync: () => {
          calls += 1;
          throw errno("EPERM");
        },
        sleep: (ms) => sleeps.push(ms),
      }),
    /EPERM/
  );
  assert.equal(calls, sleeps.length + 1);
  assert.ok(sleeps.reduce((a, b) => a + b, 0) < 2000, "bounded total wait");
});

test("a write that keeps failing exits 2 and leaves no temp file", () => {
  // Run in a child so die() does not kill the test runner.
  const tikiPath = tmpTiki();
  const script = `
    import { writeStateAtomic } from ${JSON.stringify(new URL("../scripts/state.mjs", import.meta.url).href)};
    const e = Object.assign(new Error("EPERM: held"), { code: "EPERM" });
    writeStateAtomic(${JSON.stringify(tikiPath)}, { schemaVersion: 1, activeWork: {} }, {
      renameSync: () => { throw e; }, sleep: () => {},
    });
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf-8" });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /EPERM/);
  assert.deepEqual(tmpLeftovers(tikiPath), []);
});

// ---------------------------------------------------------------------------
// Remove tombstones
// ---------------------------------------------------------------------------

test("addRemovalTombstone keeps one tombstone per work id and drops expired ones", () => {
  const now = "2026-12-15T12:00:00.000Z";
  const state = {
    history: {
      removed: [
        { workId: "issue:1", removedAt: "2026-10-01T00:00:00.000Z" },
        { workId: "issue:2", removedAt: "2026-12-10T00:00:00.000Z" },
        { workId: "issue:3", removedAt: "2026-12-11T00:00:00.000Z" },
      ],
    },
  };
  addRemovalTombstone(state, "issue:2", now);
  assert.deepEqual(state.history.removed, [
    { workId: "issue:3", removedAt: "2026-12-11T00:00:00.000Z" },
    { workId: "issue:2", removedAt: now },
  ]);
});

test("state.mjs remove leaves a tombstone in history.removed", () => {
  const tikiPath = tmpTiki();
  fs.writeFileSync(
    path.join(tikiPath, "state.json"),
    JSON.stringify({
      schemaVersion: 1,
      activeWork: {
        "issue:43": {
          type: "issue",
          issue: { number: 43, title: "x" },
          status: "pending",
          createdAt: isoAgo(HOUR),
          lastActivity: isoAgo(HOUR),
        },
      },
      history: {},
    })
  );
  const r = spawnSync(process.execPath, [STATE_MJS, "remove", "issue:43", "--tiki-path", tikiPath], {
    encoding: "utf-8",
  });
  assert.equal(r.status, 0, r.stderr);
  const s = readState(tikiPath);
  assert.equal(s.activeWork["issue:43"], undefined);
  assert.equal(s.history.removed.length, 1);
  assert.equal(s.history.removed[0].workId, "issue:43");
  assert.ok(Date.now() - Date.parse(s.history.removed[0].removedAt) < 60_000);
});

test("removedAfter: a tombstone blocks older evidence only", () => {
  const history = { removed: [{ workId: "issue:5", removedAt: "2026-12-10T00:00:00.000Z" }] };
  assert.equal(removedAfter(history, "issue:5", "2026-12-09T00:00:00.000Z"), true);
  assert.equal(removedAfter(history, "issue:5", Date.parse("2026-12-10T00:00:00.000Z")), true);
  assert.equal(removedAfter(history, "issue:5", "2026-12-11T00:00:00.000Z"), false);
  assert.equal(removedAfter(history, "issue:6", "2026-12-09T00:00:00.000Z"), false);
  assert.equal(removedAfter({}, "issue:5", "2026-12-09T00:00:00.000Z"), false);
});

const freshPlan = (number, at) => ({
  schemaVersion: 1,
  issue: { number, title: `Issue ${number}` },
  createdAt: at,
  phases: [{ number: 1, title: "one", status: "executing", content: "..." }],
});

function seedRemovalScenario({ planAt, journalAt }) {
  const tikiPath = tmpTiki();
  const removedAt = isoAgo(HOUR);
  fs.writeFileSync(
    path.join(tikiPath, "state.json"),
    JSON.stringify({
      schemaVersion: 1,
      activeWork: {},
      history: { removed: [{ workId: "issue:43", removedAt }] },
    })
  );
  if (planAt) {
    fs.writeFileSync(path.join(tikiPath, "plans", "issue-43.json"), JSON.stringify(freshPlan(43, planAt)));
  }
  if (journalAt) {
    fs.writeFileSync(
      path.join(tikiPath, "journal.ndjson"),
      JSON.stringify({ ts: journalAt, workId: "issue:43", step: "EXECUTE", event: "start" }) + "\n"
    );
  }
  return tikiPath;
}

const noGh = { fetchIssueState: () => null };

test("SC4: a removed entry is not recreated from a plan written before the removal", () => {
  const tikiPath = seedRemovalScenario({ planAt: isoAgo(2 * HOUR) });
  const r = reconcile(tikiPath, noGh);
  assert.deepEqual(r.changes, []);
  assert.equal(readState(tikiPath).activeWork["issue:43"], undefined);
});

test("SC4: a removed entry is not recreated from a journal line written before the removal", () => {
  const tikiPath = seedRemovalScenario({ journalAt: isoAgo(2 * HOUR) });
  reconcile(tikiPath, noGh);
  assert.equal(readState(tikiPath).activeWork["issue:43"], undefined);
});

test("newer evidence (re-work after the removal) still bootstraps", () => {
  const planTiki = seedRemovalScenario({ planAt: isoAgo(HOUR / 2) });
  reconcile(planTiki, noGh);
  assert.equal(readState(planTiki).activeWork["issue:43"]?.status, "executing");

  const journalTiki = seedRemovalScenario({ planAt: isoAgo(2 * HOUR), journalAt: isoAgo(HOUR / 2) });
  const cands = findBootstrapCandidates(
    readState(journalTiki),
    journalTiki,
    Date.now(),
    [{ ts: isoAgo(HOUR / 2), workId: "issue:43", step: "EXECUTE", event: "start" }]
  );
  assert.equal(cands.length, 1);
  assert.equal(cands[0].source, "journal");
});

test("end to end: state.mjs remove, then a reconcile pass, keeps the entry gone", () => {
  const tikiPath = tmpTiki();
  const born = isoAgo(2 * HOUR);
  fs.writeFileSync(
    path.join(tikiPath, "state.json"),
    JSON.stringify({
      schemaVersion: 1,
      activeWork: {
        "issue:43": {
          type: "issue",
          issue: { number: 43, title: "x" },
          status: "executing",
          pipelineStep: "EXECUTE",
          createdAt: born,
          lastActivity: born,
        },
      },
      history: {},
    })
  );
  fs.writeFileSync(path.join(tikiPath, "plans", "issue-43.json"), JSON.stringify(freshPlan(43, born)));
  fs.writeFileSync(
    path.join(tikiPath, "journal.ndjson"),
    JSON.stringify({ ts: born, workId: "issue:43", step: "EXECUTE", event: "start" }) + "\n"
  );
  const r = spawnSync(process.execPath, [STATE_MJS, "remove", "issue:43", "--tiki-path", tikiPath], {
    encoding: "utf-8",
  });
  assert.equal(r.status, 0, r.stderr);

  reconcile(tikiPath, noGh);
  reconcile(tikiPath, noGh);
  assert.equal(readState(tikiPath).activeWork["issue:43"], undefined);
});
