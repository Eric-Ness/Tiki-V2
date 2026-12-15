#!/usr/bin/env node
/**
 * reconcile-state.mjs — derive pipeline state from on-disk artifacts.
 *
 * Epic #244 / issue #245. Tiki's pipeline tracking has historically been a
 * "report" contract: each /tiki step must remember to run `state.mjs transition`
 * before it. When the LLM forgets (common in long EXECUTE runs / sub-agent
 * dispatch), the desktop kanban freezes mid-pipeline. This reconciler flips the
 * write side to a "reconcile" contract: it RECOMPUTES each active issue's true
 * pipeline step from artifacts the work physically had to produce, so a dropped
 * transition self-heals on the next pass.
 *
 * It is meant to run as a Claude Code `Stop` AND `SubagentStop` hook (see
 * .claude/settings.json) so it fires after every assistant/sub-agent turn —
 * independent of whether the imperative transition ran.
 *
 * SAFETY CONTRACT (every rule here is a fix for a real trap found in design
 * review — do not relax without re-reviewing):
 *
 *   1. activeWork-scoped. ONLY mutates issue entries that ALREADY exist in
 *      state.activeWork. It never scans plan files to CREATE entries — plan
 *      archiving is dropped as often as transitions (the repo accumulated ~120
 *      stale ACTIVE plan files for long-shipped issues before the #300
 *      migration archived them), and resurrecting strays would flood the
 *      kanban. Early steps (GET→PLAN, before an entry exists) are covered by the
 *      unconditional foreground transitions from #247, not by this reconciler.
 *      1a. AMENDMENT (#270): a NARROW bootstrap exception exists for the case
 *          where the entry itself is what got dropped (e.g. a plugin-only
 *          install whose state.mjs path is dead, so GET never created the
 *          entry). findBootstrapCandidates() may create issue:N entries from
 *          plan files, but ONLY when ALL FIVE guards pass, in order:
 *            (1) no issue:N entry already in activeWork — never clobber a
 *                tracked entry;
 *            (2) N not in history.recentIssues — but history is a bounded
 *                window that does not reach all the way back, so this guard
 *                ALONE cannot fence off plans older than the window;
 *            (3) no plans/archive/issue-N.json — archive presence means the
 *                issue shipped, even where history predates the record;
 *            (4) plan is RECENT: newest of the plan JSON's createdAt /
 *                updatedAt / auditedAt within BOOTSTRAP_RECENCY_MS (14 days)
 *                of now. JSON timestamps ONLY, never file mtime (git clone /
 *                checkout resets mtime → a fresh clone would flood). A plan
 *                with no parseable timestamp is NOT recent. This is the guard
 *                that actually holds back any stale plans guards 2+3 miss:
 *                a legit bootstrap case has a recently written plan, a
 *                weeks-stale dropped entry is an accepted miss.
 *            (5) plan parses and plan.issue.number matches the filename —
 *                a mismatch means a corrupt/hand-mangled file, never trust it.
 *            (6) #311: no history.removed tombstone for issue:N at or after
 *                the plan's newest timestamp (or the journal line's ts) — an
 *                entry the user removed by hand stays removed until newer
 *                evidence of re-work appears. See removedAfter().
 *   2. Advance-only. Never moves an item backward; only forward when artifacts
 *      justify a later step (or more phase progress) than currently recorded.
 *      2a. AMENDMENT (#272): the advance target is MAX(artifact target,
 *          journal floor) by STEP_ORDER. Every workflow command appends one
 *          intent line to .tiki/journal.ndjson as its FIRST action (see
 *          state.mjs), so the journal records "step X started" even when every
 *          transition was dropped — including GET/REVIEW, which artifacts
 *          cannot distinguish. Floor → target mapping: GET→pending,
 *          REVIEW→reviewing, PLAN→planning, AUDIT→planning, EXECUTE→executing,
 *          SHIP→shipping. Phase progress comes from ARTIFACTS ONLY: a winning
 *          journal floor carries phase null (applyTransition leaves any
 *          recorded phase untouched); when artifact and journal tie at
 *          EXECUTE, the artifact target (with its phase) wins. The journal
 *          NEVER overrides frozen / history / ship-derivation — it is
 *          consulted strictly after those, and every journal advance is still
 *          legality-pre-guarded and advance-only.
 *   3. Skips LLM-set / terminal states. Never touches status failed | paused |
 *      completed — those are decisions the artifacts can't override.
 *   4. Completion comes from history, not plan phases. "All phases complete"
 *      does NOT mean shipped (no ship/archive artifact is reliable). The
 *      authoritative done-signal is membership in history.recentIssues.
 *      4a. AMENDMENT (#271): completion may ALSO be derived from the PAIR of
 *          ship signals: plans/archive/issue-N.json exists AND GitHub reports
 *          the issue CLOSED. Both are required — the archive alone can linger
 *          past a reopen, and closed-without-archive means ship's teardown
 *          never ran (that's #247 foreground territory). gh BUDGET RULE: the
 *          gh fetcher is invoked ONLY for entries that are already ship-shaped
 *          (not frozen, not in history, archived plan present), so normal
 *          in-flight passes make ZERO gh calls and the Stop hook stays fast.
 *          DEGRADE SILENTLY: any fetcher failure (no gh, offline, non-zero,
 *          parse error, timeout) yields null → no change (see rule 6). The
 *          fetcher is injectable for tests and --print via
 *          reconcile(tikiPath, { fetchIssueState }).
 *   5. Legality pre-guarded. Every advance is checked with isLegalTransition
 *      BEFORE applyTransition, so applyTransition can never die() and crash the
 *      hook. parentRelease is always preserved.
 *      5a. AMENDMENT (#271): release:* entries are no longer skipped wholesale —
 *          they get TEARDOWN-ONLY reconciliation (reconcileReleaseEntry):
 *          (a) version already in history.recentReleases → the entry is a
 *              lingering leftover of a dropped teardown → removed;
 *          (b) NOT in history but the release def is archived at
 *              releases/archive/<version>.json (v-prefix variance tolerated,
 *              mirroring check-release-readiness.mjs) → reconstruct the release
 *              history record (issues from the archived def, tag = version,
 *              idempotent filter+unshift) and remove the entry;
 *          (c) anything else is in flight. FROZEN_STATUSES applies to
 *          releases too.
 *      5b. AMENDMENT (#312): in-flight releases get DERIVED PROGRESS from
 *          their children (releaseChildren / deriveReleaseTarget): any child
 *          started → executing/EXECUTE, every child completed →
 *          shipping/SHIP (advance-only, legality pre-guarded), and
 *          release.completedIssues is filled in. When every child is
 *          completed AND the tag exists, the def is archived (state.mjs
 *          archiveReleaseDef), the release and its children are recorded in
 *          history and their entries removed. The tag check is injectable via
 *          reconcile(tikiPath, { tagExists }) and runs ONLY for releases whose
 *          children are all completed (default: `git rev-parse` in the repo).
 *   6. Never blocks. Lenient locking (skip on contention) + a top-level guard so
 *      --quiet always exits 0. A missed pass is harmless; the next turn retries.
 *
 * Usage:
 *   node reconcile-state.mjs [--tiki-path <path>] [--dry-run] [--quiet] [--detect-drops]
 *
 *   --detect-drops (Stop hook only, #306): first run detect-drops.mjs over this
 *   turn's /tiki:* invocations (session id from the hook payload on stdin) and
 *   write a finding for each one whose `state.mjs step` call never happened.
 *
 * Exit codes: always 0 in --quiet (hook mode). Without --quiet: 0 success,
 * 2 on unexpected error (for tests/manual diagnosis).
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import {
  resolveTikiPath,
  withStateLock,
  applyTransition,
  isLegalTransition,
  STEP_ORDER,
  readJournalEntries,
  journalFloor,
  pruneJournal,
  tmpPathFor,
  renameWithRetry,
  archiveReleaseDef,
  findReleaseDefFile,
  addRemovalTombstone,
} from "./state.mjs";
import { detectDroppedSteps, readHookPayload } from "./detect-drops.mjs";

// Journal-floor → reconcile-target mapping (#272, contract amendment 2a).
// A journaled step means that step STARTED, so the status is the in-progress
// status for the step. Deliberately NO phase here — phase progress is derived
// from plan artifacts only (the journal's optional phase field is ignored).
const JOURNAL_FLOOR_TARGETS = {
  GET: { status: "pending", step: "GET" },
  REVIEW: { status: "reviewing", step: "REVIEW" },
  PLAN: { status: "planning", step: "PLAN" },
  AUDIT: { status: "planning", step: "AUDIT" },
  EXECUTE: { status: "executing", step: "EXECUTE" },
  SHIP: { status: "shipping", step: "SHIP" },
};

// Statuses the reconciler must never override (LLM-set or terminal).
const FROZEN_STATUSES = new Set(["failed", "paused", "completed"]);

// Bootstrap recency window (#270, contract rule 1a guard 4): a plan whose
// newest JSON timestamp is older than this is never bootstrapped.
export const BOOTSTRAP_RECENCY_MS = 14 * 24 * 60 * 60 * 1000;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

/** Read + parse state.json defensively (never throws past here). */
function readStateSafe(tikiPath) {
  const stateFile = path.join(tikiPath, "state.json");
  if (!fs.existsSync(stateFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf-8"));
  } catch {
    return null; // corrupt JSON — skip this pass rather than block
  }
}

/** Atomic write (unique tmp + rename with retry, #311); true on success. */
function writeStateSafe(tikiPath, state) {
  const stateFile = path.join(tikiPath, "state.json");
  const tmp = tmpPathFor(stateFile);
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf-8");
    renameWithRetry(tmp, stateFile);
    return true;
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    return false;
  }
}

function readPlanSafe(tikiPath, number) {
  const planFile = path.join(tikiPath, "plans", `issue-${number}.json`);
  if (!fs.existsSync(planFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(planFile, "utf-8"));
  } catch {
    return null;
  }
}

/**
 * Bootstrap guard 7 (#303): a candidate whose issue GitHub reports CLOSED is a
 * shipped issue whose teardown was dropped (pre-#307 ship order left the plan
 * active with no history record), not work in flight. Re-work of a closed issue
 * starts by reopening it, so CLOSED never hides real work. Without a fetcher,
 * or when gh is unavailable, the candidate is kept (offline = old behaviour).
 */
function closedOnGitHub(fetchIssueState, number) {
  if (typeof fetchIssueState !== "function") return false;
  try {
    return String(fetchIssueState(number) ?? "").toUpperCase() === "CLOSED";
  } catch {
    return false;
  }
}

/** On-disk ship signal (#271 / contract 4a, also bootstrap guard 3). */
function hasArchivedPlan(tikiPath, number) {
  return fs.existsSync(path.join(tikiPath, "plans", "archive", `issue-${number}.json`));
}

// ---------------------------------------------------------------------------
// Re-worked issues (#304). An issue number can be shipped and later worked on
// again (reopened bug, follow-up). "In history" / "has an archived plan" only
// prove that THIS piece of work is done when the ship is not older than the
// work. Without a timestamp on either side the legacy rule holds (in history
// => done), so old state files behave exactly as before.
// ---------------------------------------------------------------------------

function toMs(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (typeof value !== "string") return NaN;
  return Date.parse(value);
}

/**
 * True when history holds a ship record for `number` that is at least as new
 * as `since` (ISO string or epoch ms). A record without a parseable
 * completedAt, or an unparseable `since`, counts as shipped (legacy rule).
 */
export function shippedSince(history, number, since) {
  if (!history) return false;
  const recent = Array.isArray(history.recentIssues) ? history.recentIssues : [];
  const sinceMs = toMs(since);
  for (const r of recent) {
    if (!r || r.number !== number) continue;
    if (Number.isNaN(sinceMs)) return true;
    const doneMs = toMs(r.completedAt);
    if (Number.isNaN(doneMs) || doneMs >= sinceMs) return true;
  }
  return false;
}

/** Newest timestamp in the archived plan for `number` (ms), NaN if unknown. */
function archivedPlanMs(tikiPath, number) {
  try {
    const raw = fs.readFileSync(path.join(tikiPath, "plans", "archive", `issue-${number}.json`), "utf-8");
    const t = newestPlanTimestamp(JSON.parse(raw));
    return t === null ? NaN : t;
  } catch {
    return NaN;
  }
}

/**
 * True when an archived plan exists and still describes the current work, i.e.
 * it is not older than `since`. An archived plan older than the work is a
 * previous round, not a ship signal for this one. Unknown timestamps keep the
 * legacy rule (archived => shipped).
 */
export function archivedPlanCovers(tikiPath, number, since) {
  if (!hasArchivedPlan(tikiPath, number)) return false;
  const sinceMs = toMs(since);
  if (Number.isNaN(sinceMs)) return true;
  const archivedMs = archivedPlanMs(tikiPath, number);
  if (Number.isNaN(archivedMs)) return true;
  return archivedMs >= sinceMs;
}

/**
 * Removal tombstones (#311). When a user removes an entry by hand (desktop
 * Remove, state.mjs remove), history.removed records { workId, removedAt }.
 * Evidence older than the tombstone (a plan last touched before the removal,
 * a journal line written before it) must not bootstrap the entry back. Newer
 * evidence is genuine re-work and still does. A tombstone without a parseable
 * removedAt blocks everything for that work id; unparseable evidence is
 * treated as old.
 */
export function removedAfter(history, workId, evidence) {
  const list = Array.isArray(history?.removed) ? history.removed : [];
  const evidenceMs = toMs(evidence);
  for (const r of list) {
    if (!r || r.workId !== workId) continue;
    const removedMs = toMs(r.removedAt);
    if (Number.isNaN(removedMs) || Number.isNaN(evidenceMs)) return true;
    if (removedMs >= evidenceMs) return true;
  }
  return false;
}

/**
 * Default issue-state fetcher (#271, contract amendment 4a): asks the gh CLI
 * whether the issue is open or closed. Returns "OPEN" | "CLOSED" | null and
 * NEVER throws — any failure (gh missing, offline, non-zero exit, timeout,
 * parse error) degrades to null so the hook can never block (rule 6).
 * Injectable via reconcile(tikiPath, { fetchIssueState }) for tests/--print.
 */
export function fetchIssueStateViaGh(number) {
  try {
    const res = spawnSync("gh", ["issue", "view", String(number), "--json", "state"], {
      shell: process.platform === "win32", // PATHEXT resolution for gh.exe shims
      timeout: 5000,
      encoding: "utf-8",
    });
    if (res.error || res.status !== 0) return null;
    const parsed = JSON.parse(res.stdout);
    const s = typeof parsed.state === "string" ? parsed.state.toUpperCase() : null;
    return s === "OPEN" || s === "CLOSED" ? s : null;
  } catch {
    return null;
  }
}

/**
 * Idempotent history append for ship-derivation. state.mjs does not export its
 * append-history internals, so this mirrors the same shape: any prior record
 * for the same number is dropped, the fresh record is unshifted to the front.
 * Mutates `history` (the live state.history object) in place.
 */
function appendShipHistoryRecord(history, record) {
  const prior = Array.isArray(history.recentIssues) ? history.recentIssues : [];
  history.recentIssues = [record, ...prior.filter((r) => !(r && r.number === record.number))];
}

/** The history record shape state.mjs would have written on a real ship. */
function shipHistoryRecord(entry, number) {
  return {
    number,
    title: entry.issue.title,
    completedAt: new Date().toISOString(),
    ...(entry.parentRelease ? { parentRelease: entry.parentRelease } : {}),
  };
}

function inReleaseHistory(history, version) {
  if (!history) return false;
  const recent = Array.isArray(history.recentReleases) ? history.recentReleases : [];
  for (const r of recent) {
    if (r && r.version === version) return true;
  }
  return false;
}

/**
 * Archived release-def lookup (#271, contract amendment 5a case b). Def files
 * historically live with OR without the leading 'v' (releases/v1.2.json vs
 * releases/1.2.json) — check the version as-recorded AND the v-toggled variant,
 * mirroring check-release-readiness.mjs. Returns the file path or null.
 */
function findArchivedReleaseDefFile(tikiPath, version) {
  const toggled = version.startsWith("v") ? version.slice(1) : `v${version}`;
  for (const name of [version, toggled]) {
    const file = path.join(tikiPath, "releases", "archive", `${name}.json`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/**
 * Idempotent release history append — mirrors state.mjs append-history release
 * (filter any prior record for the same version, unshift the fresh record).
 * Mutates `history` (the live state.history object) in place.
 */
function appendReleaseHistoryRecord(history, record) {
  const prior = Array.isArray(history.recentReleases) ? history.recentReleases : [];
  history.recentReleases = [record, ...prior.filter((r) => !(r && r.version === record.version))];
}

// ---------------------------------------------------------------------------
// Release progress (#312). A release's step comes from its children:
//   no child started                 -> nothing to derive
//   some child started or completed  -> executing / EXECUTE
//   every child completed            -> shipping / SHIP
//   every child completed + tag      -> archive the def, record the release
//                                       in history, tear the entries down
// A child is "completed" when its activeWork entry says completed, or, with
// no entry, when it is in history.recentIssues. It is "started" when it has
// any activeWork entry.
// ---------------------------------------------------------------------------

/**
 * Default tag check (#312): does `refs/tags/<version>` (or the v-toggled
 * name) exist in the repo that holds `tikiPath`? Never throws; false on any
 * failure. Injectable via reconcile(tikiPath, { tagExists }) for tests.
 */
export function tagExistsViaGit(tikiPath, version) {
  try {
    const cwd = path.dirname(tikiPath);
    const toggled = version.startsWith("v") ? version.slice(1) : `v${version}`;
    for (const name of [version, toggled]) {
      const res = spawnSync("git", ["rev-parse", "-q", "--verify", `refs/tags/${name}`], {
        cwd,
        timeout: 5000,
        encoding: "utf-8",
      });
      if (!res.error && res.status === 0) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Issue numbers of a release: the entry's list, else the active def's. */
function releaseIssueNumbers(entry, tikiPath, version) {
  const fromEntry = Array.isArray(entry.release?.issues) ? entry.release.issues : [];
  let list = fromEntry;
  if (list.length === 0) {
    try {
      const file = findReleaseDefFile(tikiPath, version, "active");
      if (file) list = JSON.parse(fs.readFileSync(file, "utf-8")).issues || [];
    } catch {
      list = [];
    }
  }
  return list
    .map((i) => (typeof i === "number" ? i : Number(i?.number)))
    .filter((n) => Number.isInteger(n) && n >= 1);
}

/** { numbers, completed: number[], started: number[] } for a release. */
export function releaseChildren(state, entry, tikiPath, version) {
  const activeWork = (state && state.activeWork) || {};
  const recent = Array.isArray(state?.history?.recentIssues) ? state.history.recentIssues : [];
  const numbers = releaseIssueNumbers(entry, tikiPath, version);
  const completed = [];
  const started = [];
  for (const n of numbers) {
    const child = activeWork[`issue:${n}`];
    if (child && child.type === "issue") {
      started.push(n);
      if (child.status === "completed") completed.push(n);
    } else if (recent.some((r) => r && r.number === n)) {
      completed.push(n);
    }
  }
  return { numbers, completed, started };
}

/** The (status, step) a release's children justify, or null. */
export function deriveReleaseTarget(children) {
  const { numbers, completed, started } = children;
  if (numbers.length === 0) return null;
  if (completed.length === numbers.length) return { status: "shipping", step: "SHIP" };
  if (completed.length > 0 || started.length > 0) return { status: "executing", step: "EXECUTE" };
  return null;
}

/**
 * Derive EXECUTE phase progress from a plan's phase statuses, or null if no
 * phase has started yet. `current` is the phase in flight (or the next one).
 */
function derivePhase(plan) {
  const phases = Array.isArray(plan.phases) ? plan.phases : [];
  const total = phases.length;
  if (total === 0) return null;
  let completed = 0;
  let anyExecuting = false;
  for (const p of phases) {
    if (p && p.status === "completed") completed++;
    else if (p && p.status === "executing") anyExecuting = true;
  }
  if (completed === 0 && !anyExecuting) return null; // execution not started
  const allDone = completed >= total;
  const current = allDone ? total : Math.min(completed + 1, total);
  return { current, total, status: allDone ? "completed" : "executing" };
}

/**
 * The furthest (status, step[, phase]) justified by artifacts for an in-flight
 * issue, or null if nothing is derivable (pre-PLAN — left to #247).
 */
function deriveTarget(plan) {
  if (!plan) return null;
  const phases = Array.isArray(plan.phases) ? plan.phases : [];
  if (phases.length === 0) return null; // plan not really written yet

  const phase = derivePhase(plan);
  if (phase) {
    // EXECUTE: status stays "executing" even when all phases are done — SHIP is
    // only signalled by history membership, never fabricated here.
    return { status: "executing", step: "EXECUTE", phase };
  }
  // Plan exists, no phase started yet. Distinguish AUDIT from PLAN via the
  // audit artifact (plan.audited). Keep status "planning" until a phase runs;
  // only the step marker advances.
  if (plan.audited === true) {
    return { status: "planning", step: "AUDIT" };
  }
  return { status: "planning", step: "PLAN" };
}

/**
 * MAX(artifact target, journal floor) by STEP_ORDER (#272, amendment 2a).
 * Returns { target, journalWon }. The journal wins only when its floor step is
 * STRICTLY further than the artifact target (a tie at EXECUTE keeps the
 * artifact target so its phase progress is preserved — phase comes from
 * artifacts only). A winning floor target carries no phase.
 */
function combineWithJournalFloor(artifactTarget, floor) {
  if (!floor) return { target: artifactTarget, journalWon: false };
  const floorTarget = JOURNAL_FLOOR_TARGETS[floor.step];
  if (!floorTarget) return { target: artifactTarget, journalWon: false };
  const artIdx = artifactTarget ? STEP_ORDER[artifactTarget.step] ?? -1 : -1;
  const floorIdx = STEP_ORDER[floor.step] ?? -1;
  if (floorIdx > artIdx) {
    return { target: { ...floorTarget }, journalWon: true };
  }
  return { target: artifactTarget, journalWon: false };
}

/** Newest parseable plan JSON timestamp (epoch ms), or null if none parse. */
function newestPlanTimestamp(plan) {
  let newest = null;
  for (const key of ["createdAt", "updatedAt", "auditedAt"]) {
    const t = Date.parse(plan?.[key]);
    if (!Number.isNaN(t) && (newest === null || t > newest)) newest = t;
  }
  return newest;
}

/**
 * Scan <tikiPath>/plans for issue plans that justify CREATING an activeWork
 * entry (#270 — contract rule 1a). Returns candidate records
 * { workId, number, plan, target, title, source }; applies the five 1a guards
 * IN ORDER and never mutates state. `now` is epoch ms (callers pass
 * Date.now(); tests pin it).
 *
 * #272 EXTENSION: journal entries qualify bootstrap too. An issue:N whose
 * NEWEST journal line is within BOOTSTRAP_RECENCY_MS qualifies even with NO
 * plan file (covers a dropped GET/REVIEW, previously impossible) — guards 1-3
 * (existing entry / history / archived plan) still apply; only the recency
 * source differs (journal ts instead of plan timestamps). Targets:
 *   - journal only → the journal-floor mapping (e.g. GET → pending/GET),
 *     title from the newest journaled title ?? `Issue N`, source "journal";
 *   - plan only → exactly as before (#270), source "plan";
 *   - both → the plan candidate with target = MAX(plan target, journal floor).
 */
export function findBootstrapCandidates(state, tikiPath, now, journalEntries = []) {
  const candidates = [];
  const plansDir = path.join(tikiPath, "plans");

  let entries;
  try {
    entries = fs.readdirSync(plansDir);
  } catch {
    entries = []; // no plans dir — journal-qualified bootstrap may still apply
  }

  const activeWork = (state && state.activeWork) || {};
  const history = (state && state.history) || {};

  for (const name of entries) {
    const m = /^issue-(\d+)\.json$/.exec(name);
    if (!m) continue; // skips the archive/ subdir and any non-plan files
    const number = Number(m[1]);
    const workId = `issue:${number}`;

    // Guard 1: never clobber an entry that already exists.
    if (activeWork[workId]) continue;

    // Guard 5 (parse) is needed before guards 2-4 can read timestamps.
    const plan = readPlanSafe(tikiPath, number);
    if (!plan) continue; // missing or corrupt JSON

    // Guards 2-3 are relative to this plan's age (#304): a ship recorded after
    // the plan was written makes the plan a stale leftover; a ship that
    // predates it means the issue is being worked on again.
    const planBorn = plan.createdAt ?? plan.updatedAt;
    // Guard 2: already shipped per history.
    if (shippedSince(history, number, planBorn)) continue;
    // Guard 3: archived copy = shipped, even where history predates the record.
    if (archivedPlanCovers(tikiPath, number, planBorn)) continue;

    // Guard 4: recency from plan JSON timestamps ONLY (never file mtime —
    // git clone/checkout resets mtime and would flood a fresh clone).
    const newest = newestPlanTimestamp(plan);
    if (newest === null || now - newest > BOOTSTRAP_RECENCY_MS) continue;

    // Removed by hand after the plan was last touched (#311).
    if (removedAfter(history, workId, newest)) continue;

    // Guard 5 (rest): filename/content mismatch = corrupt, never trust it.
    if (plan.issue?.number !== number) continue;

    // A phases-empty plan is still a PLAN artifact — fall back to PLAN.
    const target = deriveTarget(plan) ?? { status: "planning", step: "PLAN" };
    candidates.push({
      workId,
      number,
      plan,
      target,
      title: plan.issue.title ?? `Issue ${number}`,
      source: "plan",
    });
  }

  // --- Journal-qualified bootstrap (#272) -----------------------------------
  const byWorkId = new Map(candidates.map((c) => [c.workId, c]));
  const newestJournalTs = new Map();
  for (const e of journalEntries || []) {
    if (!e || typeof e.workId !== "string") continue;
    if (!/^issue:\d+$/.test(e.workId)) continue;
    const t = Date.parse(e.ts);
    if (Number.isNaN(t)) continue;
    const prev = newestJournalTs.get(e.workId);
    if (prev === undefined || t > prev) newestJournalTs.set(e.workId, t);
  }

  for (const [workId, ts] of newestJournalTs) {
    // Recency: the NEWEST journal line for the workId must be inside the same
    // 14-day window — a weeks-stale journal never resurrects work.
    if (now - ts > BOOTSTRAP_RECENCY_MS) continue;

    const floor = journalFloor(journalEntries, workId);
    if (!floor) continue;
    const floorTarget = JOURNAL_FLOOR_TARGETS[floor.step];
    if (!floorTarget) continue;

    const planCandidate = byWorkId.get(workId);
    if (planCandidate) {
      // Both plan and journal qualify → target = MAX(plan target, journal floor).
      const { target, journalWon } = combineWithJournalFloor(planCandidate.target, floor);
      if (journalWon) planCandidate.target = target;
      continue;
    }

    const number = Number(workId.slice("issue:".length));
    // Guards 1-3 from #270 still apply to journal-qualified candidates,
    // relative to the journal line's age (#304).
    if (activeWork[workId]) continue;
    if (shippedSince(history, number, ts)) continue;
    if (archivedPlanCovers(tikiPath, number, ts)) continue;
    if (removedAfter(history, workId, ts)) continue;
    // No plan-file requirement: the journal alone is the signal here. (A plan
    // file that exists but failed the #270 guards — stale/corrupt/mismatched —
    // does NOT block a fresh journal; the next pass heals phase progress from
    // the artifact once the entry exists.)
    candidates.push({
      workId,
      number,
      plan: null,
      target: { ...floorTarget },
      title: floor.title ?? `Issue ${number}`,
      source: "journal",
    });
  }

  return candidates;
}

/** Structural equality for a { current, total, status } phase (null-safe). */
function phaseEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.current === b.current && a.total === b.total && a.status === b.status;
}

/**
 * Read-only report row for a release:* entry (#271) — mirrors
 * reconcileReleaseEntry's verdict without applying it. Returns null for
 * malformed entries (which the reconciler also skips).
 */
function buildReleaseRow(workId, entry, history, tikiPath, state, tagExists) {
  if (!entry || entry.type !== "release") return null;

  const recordedStatus = entry.status ?? null;
  const recordedStep = entry.pipelineStep ?? null;
  const version = entry.release?.version;

  let derivedStatus = recordedStatus;
  let derivedStep = recordedStep;
  let note = "";

  if (FROZEN_STATUSES.has(recordedStatus)) {
    note = `frozen (${recordedStatus})`;
  } else if (typeof version !== "string" || version === "") {
    note = "no version recorded";
  } else if (inReleaseHistory(history, version)) {
    derivedStatus = "(shipped → remove)";
    derivedStep = "SHIP";
    note = "in release history";
  } else if (findArchivedReleaseDefFile(tikiPath, version)) {
    derivedStatus = "(shipped → remove)";
    derivedStep = "SHIP";
    note = "archived release def";
  } else {
    // #312: mirror the child-derived progress (read-only).
    const children = releaseChildren(state, entry, tikiPath, version);
    const target = deriveReleaseTarget(children);
    const progress = `${children.completed.length}/${children.numbers.length} children completed`;
    let tagged = false;
    if (target && target.step === "SHIP" && typeof tagExists === "function") {
      try {
        tagged = tagExists(version) === true;
      } catch {
        tagged = false;
      }
    }
    if (tagged) {
      derivedStatus = "(released → archive)";
      derivedStep = "SHIP";
      note = `${progress}; tag exists`;
    } else if (
      target &&
      (STEP_ORDER[target.step] ?? -1) > (STEP_ORDER[recordedStep] ?? -1) &&
      isLegalTransition(recordedStatus, target.status)
    ) {
      derivedStatus = target.status;
      derivedStep = target.step;
      note = progress;
    } else {
      note = target ? `release in flight (${progress})` : "release in flight";
    }
  }

  const drift = derivedStatus !== recordedStatus || derivedStep !== recordedStep;

  return {
    workId,
    number: null,
    recordedStatus,
    recordedStep,
    recordedPhase: null,
    derivedStatus,
    derivedStep,
    derivedPhase: null,
    drift,
    note,
  };
}

/**
 * Build a recorded-vs-derived report for every issue:* and release:* entry in
 * activeWork.
 *
 * PURE / READ-ONLY: reads plan files but never mutates state. This powers the
 * `--print` "reconciler doctor" — a human-readable snapshot of what state.json
 * RECORDS versus what the on-disk artifacts IMPLY, so a dropped /tiki transition
 * (the freeze class from epic #244) is visible at a glance. `drift: true` marks a
 * row the reconciler WOULD advance on its next pass.
 *
 * Mirrors reconcileEntry's decision sources without applying them:
 *   - frozen status (failed | paused | completed) → derived == recorded (the
 *     reconciler never touches these), so drift is false by construction.
 *   - in history → derived is SHIP (completed for a release child, otherwise the
 *     entry would be removed).
 *   - ship-shaped (#271: archived plan, not in history) → IF a fetcher was
 *     injected via `options.fetchIssueState` AND it reports CLOSED, derived is
 *     the ship-derivation verdict; a missing fetcher or an OPEN/null answer
 *     keeps the row in-sync with an explanatory note — drift is NEVER
 *     fabricated from an unconfirmable signal (SC5). There is deliberately NO
 *     default fetcher here: only --print (main) passes fetchIssueStateViaGh,
 *     so programmatic buildReport callers stay gh-free.
 *   - otherwise → MAX(deriveTarget(plan), journal floor) (#272, amendment 2a);
 *     a journal-floor-won derivation is noted `journal floor: <STEP>` and
 *     keeps the recorded phase (the journal carries no phase information);
 *     a null combined target (pre-PLAN, no journal) is left as-is.
 *
 * Release rows (#271, amendment 5a) mirror reconcileReleaseEntry: recorded
 * triple as-is; derived shows the teardown verdict when the version is in
 * history.recentReleases or the def is archived, else derived == recorded.
 *
 * Also appends one "would create (bootstrap #270)" row per plan bootstrap
 * candidate and one "would create (journal #272)" row per journal-only
 * candidate (recorded -/- since no entry exists yet) so --print previews
 * entry creation. STRICTLY read-only: --print never prunes the journal.
 */
export function buildReport(state, tikiPath, { fetchIssueState = null, tagExists = null } = {}) {
  const rows = [];
  const activeWork = (state && state.activeWork) || {};
  const history = (state && state.history) || {};
  const journalEntries = readJournalEntries(tikiPath); // once per report (#272)

  for (const [workId, entry] of Object.entries(activeWork)) {
    if (workId.startsWith("release:")) {
      const row = buildReleaseRow(workId, entry, history, tikiPath, state, tagExists);
      if (row) rows.push(row);
      continue;
    }
    if (!workId.startsWith("issue:")) continue;
    if (!entry || entry.type !== "issue" || !entry.issue) continue;
    const number = entry.issue.number;

    const recordedStatus = entry.status ?? null;
    const recordedStep = entry.pipelineStep ?? null;
    const recordedPhase = entry.phase
      ? {
          current: entry.phase.current ?? null,
          total: entry.phase.total ?? null,
          status: entry.phase.status ?? null,
        }
      : null;

    let derivedStatus = recordedStatus;
    let derivedStep = recordedStep;
    let derivedPhase = recordedPhase;
    let note = "";

    if (FROZEN_STATUSES.has(recordedStatus)) {
      note = `frozen (${recordedStatus})`;
    } else if (typeof number === "number" && shippedSince(history, number, entry.createdAt)) {
      derivedStatus = entry.parentRelease ? "completed" : "(shipped → remove)";
      derivedStep = "SHIP";
      derivedPhase = null;
      note = "in history";
    } else if (typeof number === "number" && archivedPlanCovers(tikiPath, number, entry.createdAt)) {
      // Ship-shaped (#271): the fetcher is only consulted HERE (gh budget rule).
      let ghState = null;
      if (typeof fetchIssueState === "function") {
        try {
          ghState = fetchIssueState(number);
        } catch {
          ghState = null; // degrade silently, like the reconcile pass
        }
      }
      if (ghState === "CLOSED") {
        derivedStatus = entry.parentRelease ? "completed" : "(ship-derived → remove)";
        derivedStep = "SHIP";
        derivedPhase = null;
        note = "archived plan; gh closed";
      } else {
        // Fetcher absent, failed, or the issue is genuinely open: the ship
        // signal is unconfirmed — stay in-sync, never fabricate drift (SC5).
        note = "archived plan; gh unavailable/open";
      }
    } else {
      const plan = readPlanSafe(tikiPath, number);
      const { target, journalWon } = combineWithJournalFloor(
        deriveTarget(plan),
        journalFloor(journalEntries, workId)
      );
      if (target) {
        derivedStatus = target.status;
        derivedStep = target.step;
        // A journal floor carries no phase information: the reconciler's
        // applyTransition leaves the recorded phase untouched, so the derived
        // row must too (else shipped-ish entries show phantom phase drift).
        derivedPhase = journalWon ? recordedPhase : target.phase ?? null;
        if (journalWon) note = `journal floor: ${target.step}`;
      } else {
        note = plan ? "plan has no phases" : "no plan (pre-PLAN, see #247)";
      }
    }

    const drift =
      derivedStatus !== recordedStatus ||
      derivedStep !== recordedStep ||
      !phaseEqual(recordedPhase, derivedPhase);

    rows.push({
      workId,
      number,
      recordedStatus,
      recordedStep,
      recordedPhase,
      derivedStatus,
      derivedStep,
      derivedPhase,
      drift,
      note,
    });
  }

  // Mirror the bootstrap rule (#270 + journal extension #272): plans/journals
  // that WOULD create an entry on the next real pass show up in the doctor as
  // "would create" rows. Read-only — findBootstrapCandidates never mutates
  // state, and --print never prunes the journal.
  for (const c of findBootstrapCandidates(state, tikiPath, Date.now(), journalEntries)) {
    if (closedOnGitHub(fetchIssueState, c.number)) continue; // guard 7 (#303)
    rows.push({
      workId: c.workId,
      number: c.number,
      recordedStatus: null,
      recordedStep: null,
      recordedPhase: null,
      derivedStatus: c.target.status,
      derivedStep: c.target.step,
      derivedPhase: c.target.phase ?? null,
      drift: true,
      note: c.source === "journal" ? "would create (journal #272)" : "would create (bootstrap #270)",
    });
  }

  return rows;
}

/** Render one report row's (status, step, phase) triple compactly. */
function fmtCell(status, step, phase) {
  const p = phase ? ` ${phase.current ?? "?"}/${phase.total ?? "?"}` : "";
  return `${status ?? "-"}/${step ?? "-"}${p}`;
}

/** Render buildReport() rows as a human-readable, ASCII-only table. */
export function formatReport(rows) {
  if (!rows || rows.length === 0) {
    return "Reconciler doctor: no active entries to report.";
  }
  const lines = [
    `Reconciler doctor — ${rows.length} active entr${rows.length === 1 ? "y" : "ies"}`,
    "",
  ];
  for (const r of rows) {
    const marker = r.drift ? "<-- DRIFT" : "ok";
    const noteStr = r.note ? `  [${r.note}]` : "";
    lines.push(
      `  ${r.workId.padEnd(12)} recorded: ${fmtCell(
        r.recordedStatus,
        r.recordedStep,
        r.recordedPhase
      ).padEnd(26)} derived: ${fmtCell(
        r.derivedStatus,
        r.derivedStep,
        r.derivedPhase
      ).padEnd(26)} ${marker}${noteStr}`
    );
  }
  const driftCount = rows.filter((r) => r.drift).length;
  lines.push("");
  lines.push(
    driftCount === 0
      ? "All active entries are in sync with their artifacts."
      : `${driftCount} entr${driftCount === 1 ? "y" : "ies"} drifted — the reconciler will heal on its next pass.`
  );
  return lines.join("\n");
}

/**
 * Reconcile a single issue entry in place. Returns a small change record or null
 * if nothing changed. Mutates `state` only via guarded applyTransition / delete.
 * Ordering is contractual: frozen check, then history FIRST (rule 4), then
 * ship-derivation (amendment 4a), then the in-flight advance to MAX(artifact
 * target, journal floor) (amendment 2a) — an entry healed by ship-derivation
 * returns immediately and is never also advanced, so the journal can never
 * override frozen / history / ship-derivation.
 */
function reconcileEntry(state, workId, entry, history, tikiPath, fetchIssueState, journalEntries) {
  if (!entry || entry.type !== "issue" || !entry.issue) return null;
  const number = entry.issue.number;
  if (typeof number !== "number") return null;

  const status = entry.status;
  if (FROZEN_STATUSES.has(status)) return null; // never fight failed/paused/completed

  // --- Completion via history (the authoritative done-signal) ---------------
  // Only a ship at least as new as this entry counts (#304): an entry created
  // after its issue's history record is that issue being worked on again.
  if (shippedSince(history, number, entry.createdAt)) {
    if (entry.parentRelease) {
      // Release child: should end as completed; the release teardown keeps it.
      if (status !== "completed" && isLegalTransition(status, "completed")) {
        applyTransition(state, {
          workId,
          toStatus: "completed",
          toStep: "SHIP",
          phase: null,
          parallelExecution: null,
          parentRelease: undefined, // preserve
          issue: null,
          release: null,
        });
        return { workId, action: "completed" };
      }
      return null;
    }
    // Standalone & already shipped but lingering in activeWork → remove it, so
    // the display stops showing a stale "executing" for a closed issue.
    delete state.activeWork[workId];
    return { workId, action: "removed" };
  }

  // --- Ship-derivation (#271, contract amendment 4a) -------------------------
  // Not frozen, not in history. The archived plan is the on-disk ship signal;
  // gh confirms the issue actually closed (the archive alone can linger past a
  // reopen). BUDGET RULE: the fetcher only runs PAST the archive check, so a
  // normal in-flight pass makes zero gh calls.
  if (archivedPlanCovers(tikiPath, number, entry.createdAt)) {
    let ghState = null;
    try {
      ghState = typeof fetchIssueState === "function" ? fetchIssueState(number) : null;
    } catch {
      ghState = null; // degrade silently (rule 6)
    }
    if (ghState === "CLOSED") {
      if (entry.parentRelease) {
        // Release child: keep the entry for the release teardown, mark it done.
        // Legality pre-guard so applyTransition can never die() (rule 5).
        if (status !== "completed" && isLegalTransition(status, "completed")) {
          appendShipHistoryRecord(history, shipHistoryRecord(entry, number));
          applyTransition(state, {
            workId,
            toStatus: "completed",
            toStep: "SHIP",
            phase: null,
            parallelExecution: null,
            parentRelease: undefined, // preserve
            issue: null,
            release: null,
          });
          return { workId, action: "ship-derived: completed" };
        }
        return null; // illegal from here — leave it alone, never crash the hook
      }
      // Standalone: record the ship in history, drop the lingering entry.
      appendShipHistoryRecord(history, shipHistoryRecord(entry, number));
      delete state.activeWork[workId];
      return { workId, action: "ship-derived: removed" };
    }
    // "OPEN" or null (gh unavailable/failed): no ship change — fall through to
    // the in-flight advance (a genuinely reopened issue is in flight again).
  }

  // --- In-flight: advance to MAX(artifact target, journal floor) (#272) -----
  // Phase progress always comes from artifacts: a winning journal floor has no
  // phase, and applyTransition leaves the recorded phase untouched on null.
  const plan = readPlanSafe(tikiPath, number);
  const { target, journalWon } = combineWithJournalFloor(
    deriveTarget(plan),
    journalFloor(journalEntries, workId)
  );
  if (!target) return null;

  const curIdx = STEP_ORDER[entry.pipelineStep] ?? -1;
  const tgtIdx = STEP_ORDER[target.step] ?? -1;

  const stepAdvances = tgtIdx > curIdx;
  const phaseAdvances =
    tgtIdx === curIdx &&
    target.step === "EXECUTE" &&
    target.phase &&
    (target.phase.current > (entry.phase?.current ?? 0) ||
      entry.phase?.status !== target.phase.status);

  if (!stepAdvances && !phaseAdvances) return null;

  // Legality pre-guard so applyTransition can never die() (would crash the hook).
  if (!isLegalTransition(status, target.status)) return null;

  applyTransition(state, {
    workId,
    toStatus: target.status,
    toStep: target.step,
    phase: target.phase ?? null,
    parallelExecution: null,
    parentRelease: undefined, // preserve existing
    issue: null,
    release: null,
  });
  return {
    workId,
    action: journalWon
      ? `journal floor: ${target.step}`
      : stepAdvances
        ? `advanced to ${target.step}`
        : `phase ${target.phase.current}/${target.phase.total}`,
  };
}

/**
 * Reconcile a single release entry in place (#271, contract amendment 5a;
 * progress since #312): (a) version already in history.recentReleases →
 * remove the lingering entry; (b) def archived but the history append was
 * dropped → reconstruct the release history record from the archived def,
 * then remove; (c) in flight → derive step/status from the children
 * (advance-only, legality pre-guarded) and fill release.completedIssues;
 * (d) every child completed and the tag exists → archive the def, record the
 * release and its children in history, remove the entries. Returns a change
 * record or null.
 */
function reconcileReleaseEntry(state, workId, entry, history, tikiPath, { tagExists = null, dryRun = false } = {}) {
  if (!entry || entry.type !== "release") return null;
  if (FROZEN_STATUSES.has(entry.status)) return null; // frozen releases too
  const version = entry.release?.version;
  if (typeof version !== "string" || version === "") return null;

  // (a) Already in history — the teardown ran but the entry deletion dropped.
  if (inReleaseHistory(history, version)) {
    delete state.activeWork[workId];
    return { workId, action: "release: removed (in history)" };
  }

  // (b) Def archived (the on-disk ship signal for releases) but history record
  // missing — reconstruct it, then drop the entry.
  const defFile = findArchivedReleaseDefFile(tikiPath, version);
  if (defFile) {
    let def = null;
    try {
      def = JSON.parse(fs.readFileSync(defFile, "utf-8"));
    } catch {
      def = null; // corrupt def — fall back to the entry's own issue list
    }
    appendReleaseHistoryRecord(history, {
      version,
      issues: def?.issues ?? entry.release?.issues ?? [],
      completedAt: new Date().toISOString(),
      tag: version,
    });
    delete state.activeWork[workId];
    return { workId, action: "release: torn down (archived def)" };
  }

  // (c) In flight: derive progress from the children (#312).
  const children = releaseChildren(state, entry, tikiPath, version);
  const target = deriveReleaseTarget(children);
  if (!target) return null;

  // (d) Every child completed AND the tag exists: the release shipped but its
  // teardown was dropped. Archive the def, record the release, drop the
  // entries. The tag check runs ONLY here (like the gh budget rule).
  if (target.step === "SHIP") {
    let tagged = false;
    try {
      tagged = typeof tagExists === "function" ? tagExists(version) === true : false;
    } catch {
      tagged = false;
    }
    if (tagged) {
      const completedAt = new Date().toISOString();
      if (!dryRun) {
        try {
          archiveReleaseDef(tikiPath, version, { completedAt });
        } catch {
          return null; // def move failed: leave everything for the next pass
        }
      }
      for (const n of children.numbers) {
        const childId = `issue:${n}`;
        const child = state.activeWork[childId];
        if (child && child.type === "issue" && child.parentRelease === version) {
          if (!(history.recentIssues || []).some((r) => r && r.number === n)) {
            appendShipHistoryRecord(history, {
              number: n,
              title: child.issue?.title ?? `Issue ${n}`,
              completedAt,
              parentRelease: version,
            });
          }
          delete state.activeWork[childId];
          addRemovalTombstone(state, childId, completedAt);
        }
      }
      appendReleaseHistoryRecord(history, {
        version,
        issues: children.numbers,
        completedAt,
        tag: version,
      });
      delete state.activeWork[workId];
      return { workId, action: "release: archived (children completed, tag exists)" };
    }
  }

  const actions = [];
  // completedIssues mirrors the children (idempotent append).
  entry.release = entry.release || {};
  const known = Array.isArray(entry.release.completedIssues) ? entry.release.completedIssues : [];
  const missing = children.completed.filter((n) => !known.includes(n));
  if (missing.length > 0) {
    entry.release.completedIssues = [...known, ...missing];
    actions.push(`completedIssues +${missing.join(",")}`);
  }

  const curIdx = STEP_ORDER[entry.pipelineStep] ?? -1;
  const tgtIdx = STEP_ORDER[target.step];
  if (tgtIdx > curIdx && isLegalTransition(entry.status, target.status)) {
    applyTransition(state, {
      workId,
      toStatus: target.status,
      toStep: target.step,
      phase: null,
      parallelExecution: null,
      parentRelease: undefined,
      issue: null,
      release: null,
    });
    actions.unshift(`advanced to ${target.step}`);
  }

  if (actions.length === 0) return null;
  return { workId, action: `release: ${actions.join("; ")}` };
}

/**
 * Run one reconcile pass. Returns { changes: [...], journalPruned } (changes
 * empty if nothing to do or the lock was contended). Writes state.json only
 * when a reconcile change exists (so the watcher isn't churned every turn) —
 * journal pruning (#272) alone NEVER causes a state.json write: it rewrites
 * only journal.ndjson, inside the same locked pass, and is skipped on
 * --dry-run.
 */
export function reconcile(
  tikiPath,
  {
    dryRun = false,
    fetchIssueState = fetchIssueStateViaGh,
    tagExists = (version) => tagExistsViaGit(tikiPath, version),
  } = {}
) {
  const result = { changes: [], journalPruned: 0 };

  const pass = () => {
    const state = readStateSafe(tikiPath);
    if (!state || typeof state !== "object") return;
    state.activeWork = state.activeWork || {};
    // Attach history to the state object so ship-derivation appends (#271)
    // land in the same object that gets written back.
    state.history = state.history || {};
    const history = state.history;
    // Read the journal ONCE per pass (#272) and thread it everywhere.
    const journalEntries = readJournalEntries(tikiPath);

    for (const [workId, entry] of Object.entries(state.activeWork)) {
      if (workId.startsWith("issue:")) {
        const change = reconcileEntry(state, workId, entry, history, tikiPath, fetchIssueState, journalEntries);
        if (change) result.changes.push(change);
      }
    }
    // Releases AFTER issues (#312): their progress is derived from the
    // children, so the children are healed first in the same pass.
    for (const [workId, entry] of Object.entries(state.activeWork)) {
      if (workId.startsWith("release:")) {
        // Release teardown (#271) and derived progress (#312).
        const change = reconcileReleaseEntry(state, workId, entry, history, tikiPath, {
          tagExists,
          dryRun,
        });
        if (change) result.changes.push(change);
      }
    }

    // Bootstrap (#270, contract rule 1a + journal extension #272): create
    // entries for recent plans/journals whose GET transition was dropped. Runs
    // after the entry loop, inside the same locked pass. applyTransition
    // creates fresh entries without a legality check when `issue` is provided,
    // so no isLegalTransition pre-guard needed.
    for (const c of findBootstrapCandidates(state, tikiPath, Date.now(), journalEntries)) {
      if (closedOnGitHub(fetchIssueState, c.number)) {
        // Tombstone it so later passes skip it without asking GitHub again
        // (the #311 guard ignores evidence older than a tombstone).
        addRemovalTombstone(state, c.workId, new Date().toISOString());
        result.changes.push({ workId: c.workId, action: "not bootstrapped: closed on GitHub (#303)" });
        continue;
      }
      applyTransition(state, {
        workId: c.workId,
        toStatus: c.target.status,
        toStep: c.target.step,
        phase: c.target.phase ?? null,
        parallelExecution: null,
        parentRelease: undefined,
        issue: { number: c.number, title: c.title },
        release: null,
      });
      result.changes.push({
        workId: c.workId,
        action: c.source === "journal"
          ? `bootstrapped at ${c.target.step} (journal)`
          : `bootstrapped at ${c.target.step}`,
      });
    }

    if (!dryRun && result.changes.length > 0) {
      writeStateSafe(tikiPath, state);
    }

    // Journal pruning (#272): drop journal lines for shipped work (history
    // members), AFTER the state write so a failed write can't orphan lines
    // whose history record never landed. pruneJournal is thresholded
    // (>= 50 total / >= 10 prunable lines) and atomic; it touches ONLY
    // journal.ndjson — never state.json — so a prune-only pass leaves
    // state.json byte-identical (the changes-based write rule above is the
    // sole state writer).
    if (!dryRun) {
      result.journalPruned = pruneJournal(tikiPath, state);
    }
  };

  if (dryRun) {
    pass();
  } else {
    // Lenient: a contended lock returns undefined and we simply skip this pass.
    withStateLock(tikiPath, pass, { lenient: true });
  }

  return result;
}

/**
 * Dropped-step detection hook-in (#306). Only the Stop hook passes
 * --detect-drops (a SubagentStop ends mid-turn, so judging there would flag
 * the parent's step calls that have not happened yet). Never throws.
 */
function runDropDetection(tikiPath) {
  try {
    const payload = readHookPayload();
    if (payload.hook_event_name && payload.hook_event_name !== "Stop") return [];
    return detectDroppedSteps(tikiPath, { sessionId: payload.session_id });
  } catch {
    return [];
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const quiet = args.quiet === true;
  const dryRun = args["dry-run"] === true;

  try {
    const tikiPath = resolveTikiPath(args["tiki-path"]);

    // --print: read-only "reconciler doctor". Snapshot recorded-vs-derived
    // state and exit WITHOUT reconciling (never mutates state.json).
    if (args.print === true) {
      const state = readStateSafe(tikiPath);
      // --print is the ONE buildReport caller that gets the real gh fetcher
      // (#271): it's interactive, so the ship-shaped gh lookups are wanted.
      const rows = state
        ? buildReport(state, tikiPath, {
            fetchIssueState: fetchIssueStateViaGh,
            tagExists: (v) => tagExistsViaGit(tikiPath, v),
          })
        : [];
      process.stdout.write(formatReport(rows) + "\n");
      process.exit(0);
    }

    // #306: judge this turn's /tiki:* invocations for dropped step calls
    // BEFORE reconciling, so a drop is recorded as a finding even though the
    // pass below may heal its state.
    if (args["detect-drops"] === true && !dryRun) {
      runDropDetection(tikiPath);
    }

    const result = reconcile(tikiPath, { dryRun });
    if (!quiet) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    }
    process.exit(0);
  } catch (e) {
    // Hook mode must never block the turn; swallow and exit 0.
    if (!quiet) {
      process.stderr.write(`reconcile-state.mjs: ${e.message}\n`);
      process.exit(2);
    }
    process.exit(0);
  }
}

import { fileURLToPath } from "node:url";
const isCliEntry = (() => {
  try {
    const thisFile = fileURLToPath(import.meta.url);
    const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : null;
    return entryFile !== null && path.resolve(thisFile) === entryFile;
  } catch {
    return false;
  }
})();

if (isCliEntry) {
  main();
}
