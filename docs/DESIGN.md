# Tiki Architecture

> **Last verified against code: 2026-12-15** (commit `360c48d`, v1.0.1).
> This replaces the February 2026 design spec, now at
> [archive/DESIGN-2026-02.md](archive/DESIGN-2026-02.md). It describes what the code
> **does**, including where it falls short. Where the two disagree, the code wins and
> this file should be fixed.
>
> Related: [REVIEW-2026-12.md](REVIEW-2026-12.md) (current weaknesses and the issue
> audit), [ARCHITECTURE-REVIEW-2026-06.md](ARCHITECTURE-REVIEW-2026-06.md) (the June
> diagnosis), [HOOKS.md](HOOKS.md) (lifecycle hooks),
> [SELF-IMPROVEMENT.md](SELF-IMPROVEMENT.md) (proposed verifier/coach loops).

---

## 1. What Tiki is

Tiki is a workflow framework that runs inside Claude Code and turns a GitHub issue into
a shipped commit through six steps:

```text
GET → REVIEW → PLAN → AUDIT → EXECUTE → SHIP
```

Two products share one version number:

| Product | What it is | Where |
|---|---|---|
| **Framework** | Slash commands (`/tiki:*`) written as Markdown + XML prompts, plus Node scripts the prompts call to record state | `packages/framework/` |
| **Desktop** | Tauri app (Rust backend, React frontend) with terminals, a kanban, a dependency graph and a detail panel, all rendering the `.tiki/` files | `apps/desktop/` |
| Shared contract | JSON schemas, TypeScript types, the canonical transition table, golden fixtures | `packages/shared/` |

The defining property: **the pipeline's executor is an LLM following prose.** The
commands describe what to do; Claude does it. Every state change is a bash line in a
command file that Claude is asked to run. Scripts validate what they are given, but
nothing forces a script to be called. Most of the reliability work in the project's
history is about compensating for that (see §7).

## 2. The pipeline, step by step

What each command produces, and which of those artifacts are durable (survive a missed
state update, so the reconciler can derive the step from disk):

| Command | Does | Writes state via | Durable artifact |
|---|---|---|---|
| `/tiki:get N` | Fetches the issue with `gh`, shows it | `state.mjs step issue:N GET --title …`; `state.mjs enrich` caches title/labels | none (journal line only) |
| `/tiki:review N` | Analyses the issue, drafts success criteria (each `auto` with an executable `check`, or `manual`) | `step issue:N REVIEW` | none |
| `/tiki:plan N` | Writes `.tiki/plans/issue-N.json`: success criteria (with `kind`/`check`), a test-first phase 1 (`testFirst: true`), phases with files, verification strings, dependencies, coverage matrix | `step issue:N PLAN`, then `step … PLAN --outcome ok --phase-*` | plan file exists |
| `/tiki:audit N` | Checks the plan (coverage, conflicts, testable verification); `plan.mjs audit-check` fails an `auto` criterion without a check | `step issue:N AUDIT`; on pass `step … AUDIT --outcome ok` (also sets `audited`; refused when audit-check would fail, #314) | `audited: true` in the plan |
| `/tiki:execute N` | Runs each phase in a fresh sub-agent (`Task`), optionally in parallel groups; runs tests when configured; recomputes criteria | `plan.mjs red-check` after the test-first phase (`--outcome pause` when it fails); per phase: `step issue:N EXECUTE --phase-*`, `plan.mjs phase`, `plan.mjs verify-criteria`; after the last phase `plan.mjs verify-criteria --run`; `state.mjs parallel`, `heal-attempt`; `run-hook.mjs`; `step … EXECUTE --outcome fail\|pause` on failure branches; `step issue:N SHIP` when done | `phases[].status`, `redEvidence`/`evidence` per criterion, `lockedFiles` |
| `/tiki:ship N` | Confirms manual criteria, runs the SHIP gate, tests, tears down state, then commits, pushes, closes the issue | `step issue:N SHIP`, `plan.mjs verify-manual`, `plan.mjs ship-check` (`--outcome pause` when it refuses), then ONE `state.mjs ship-finalize issue:N` BEFORE `git commit` (history record → remove, or `completed` for a release child → plan archive → SHIP `ok` journal line, #307), so the ship commit contains the teardown; `--outcome pause` on test/hook/verification failure, `--outcome fail` on push failure | archived plan + history record (in the commit) + closed issue |
| `/tiki:yolo N` | Runs all six in sequence | as above | as above |
| `/tiki:release vX.Y.Z` | Runs every issue in a release in dependency waves (worktree sub-agents running `/tiki:yolo N --parent-release vX`), then version bump, PR, CI, merge, tag | `state.mjs release create` (def), `step release:vX EXECUTE --release-issues …`, `release-wave`, `step release:vX SHIP` (before the readiness gate), `release archive` (also records the release in history, #317) | `.tiki/releases/vX.json` → `releases/archive/` (moved by `state.mjs release archive`, or by the reconciler once every child is completed and the tag exists, #312) |
| `/tiki:research` | Writes `.tiki/research/*.md` | none | the doc |
| `/tiki:scaffold` | Greenfield interview → brief + draft epic/issue spine → pushes issues | none | `.tiki/onboarding/` |
| `/tiki:claudemd` | Generates a project `CLAUDE.md` from a scaffold brief | none | `CLAUDE.md` |
| `/tiki:update` | Updates the framework: `update-framework.mjs` updates the Claude Code plugin (`claude plugin marketplace update` + `plugin update`), then refreshes the project's `.claude/tiki/scripts/` from the new plugin's `bootstrap-scripts.mjs`, or re-runs its `install.js` for a copy install; `--check` only reports | none (no work item) | the plugin cache (via the `claude` CLI), `.claude/tiki/scripts/`, `.tiki/.framework-version`; copy installs: `.claude/commands/tiki/`, `.claude/settings.json` |
| `/tiki:init` | Sets up the current project without the desktop: `init-project.mjs` seeds `.tiki/state.json` and `config.json` if absent, appends the runtime files to `.gitignore`, reports git/remote/`gh` | none (no work item) | `.tiki/state.json`, `.tiki/config.json`, `.gitignore` (create or append only) |
| `/tiki:version` | Shows installed framework/script versions, checks for updates, shows the findings log (`state.mjs findings`) and Tiki v1 leftovers (`legacy-files.mjs`) | none | none |

Every state change a command makes goes through **one call per step boundary**,
`state.mjs step <work-id> <STEP> [--outcome start|ok|fail|pause]` (#306). It journals and
transitions under one lock, prints a `TIKI-STATE:` line, and on an illegal move exits 1
with a STOP instruction. Every shim block in a command is followed by a stop rule, and
every `<error>` branch records `--outcome fail|pause` (or is marked `state="none"` when
there is nothing to record). Guard tests enforce all three (#305, #306).

Command sources: `packages/framework/commands/*.md` (13 files, ~3,900 lines; `release.md`
alone is about 1,000). Commands are Markdown with XML blocks (`<instructions>`,
`<state-management>`, `<sub-agent-protocol>`, `<auto-heal>`, `<lifecycle-hooks>` …).

### Verification and tests (as built, #314)

Success criteria are proven by evidence the scripts collect, not by the agent that wrote
the code ([SELF-IMPROVEMENT.md](SELF-IMPROVEMENT.md) Loop A, slices 2-5):

- **Executable criteria.** A criterion has `kind: "auto"` and `check: {command, expect,
  timeoutSeconds?}`, or `kind: "manual"`. A criterion without `kind` is legacy and treated
  as manual. `plan.mjs audit-check N` (and `step … AUDIT --outcome ok`, and `plan.mjs
  audited`) refuse a plan whose `auto` criterion has no usable check.
- **Red check.** `plan.mjs red-check N` runs every check before implementation and stores
  the run as `redEvidence`. A check that already passes is an error under
  `workflow.verification.tdd: "required"`, a warning (recorded in the plan's
  `tddWarnings`) under `"preferred"` (the default), and `"off"` skips the step. It also
  copies the files of `testFirst` phases into the plan's `lockedFiles`.
- **Test lock.** `lock-hook.mjs` (a `PreToolUse` hook on `Edit|Write|MultiEdit|NotebookEdit`)
  blocks edits to `lockedFiles` while the issue is `executing` at EXECUTE. Only the user
  unlocks a file (`plan.mjs unlock N --file --reason`, recorded in `unlocks[]`). Auto-heal
  is told never to edit a locked test to make it pass. The hook does not see Bash, so a
  shell redirect can still bypass it; it fails open on any error.
- **Independent run.** `plan.mjs verify-criteria N --run` runs the checks after the last
  phase and stores `evidence` (`exitCode`, `matched`, `timedOut`, `durationMs`,
  `outputHash`, a 20-line `tail`, `commit`). `verified` is set only from evidence
  (`evidenceProves`: passing check evidence for the current command, newer than the red
  run; for manual and legacy criteria, a `verify-manual` mark with `by` and `ts`). Without
  `--run` it only recomputes from stored evidence. Phase completion verifies nothing.
- **SHIP gate.** `plan.mjs ship-check N` (read-only) and `state.mjs ship-finalize` refuse
  when an `auto` criterion lacks passing evidence newer than its red run (under `tdd:
  required`, also when it has no failing red run). Manual criteria that nobody confirmed are
  warnings. There is no override flag.
- **Checks that cannot fail** (from the unlazy skill). `lintCheck` in `state.mjs` is part
  of the criteria audit (`audit-check`, `red-check`, AUDIT `--outcome ok`): a command that
  prints fixed output (`echo ok`), masks its exit code (`|| true`, `; exit 0`) or pipes into
  `tail`/`head`/`tee` without `pipefail`, or an `expect` that matches empty output, is an
  error. An `expect` that is a generic word (`ok`, `pass`) or also matches typical failure
  output is a warning.
- **Abandon is a handoff, not a pass.** Only the user abandons a criterion that cannot be
  met in this issue: `plan.mjs abandon N SC3 --reason --by` (a proven criterion cannot be
  abandoned; `--clear` undoes it). It is never `verified`; `red-check` and
  `verify-criteria --run` skip it; `ship-check`/`ship-finalize` stop blocking on it and list
  it under `handoffs`, which SHIP must name in the report and close comment. Invariant
  `abandoned-not-verified`.
- **Requirements inventory.** REVIEW lists every independently required outcome of the
  issue; PLAN stores it in `plan.requirements` (`R<n>` with `criteria` or `outOfScope`).
  The criteria audit refuses a requirement with neither, both, or a missing SC; a plan with
  no inventory only warns (legacy). Out-of-scope requirements are SHIP handoffs. Invariant
  `requirements-covered`.
- **Desktop plan saves keep every field.** The PlanEditor draft is built by
  `utils/editorPlan.ts` (`toEditorPlan`, spreads the whole plan) and the Rust plan structs
  carry `#[serde(flatten)] extra`, so a desktop save no longer strips `audited`,
  `lockedFiles`, `unlocks`, `requirements`, `abandoned` or fields added later.
- Tests still run after a phase only if `workflow.tests.runOnEachPhase` is true or the
  phase's verification text mentions a test word; SHIP runs the suite when `runBeforeShip`
  is true (default).

**Security: checks execute plan-authored commands.** `check.command` is written into the
plan by the model during REVIEW/PLAN and run by `red-check` and `verify-criteria --run`
with the user's privileges, from the repository root, through a shell (`workflow.verification.shell`;
on Windows Git Bash when found, else the platform shell). A malicious or careless plan can
therefore run anything a user could type. Mitigations: AUDIT shows every check; commands
run through a Node supervisor that kills the whole process tree after
`checkTimeoutSeconds` (default 120, per-check `timeoutSeconds`) or when output passes
`maxOutputBytes` (default 16 MiB); `FORCE_COLOR=0`/`NO_COLOR=1` are set; nothing from the
plan is interpolated into any other command (the command string is passed to the shell
as-is, and evidence is stored as data). Review plan checks the way you would review a
script before running it, especially plans for issues filed by other people.


## 3. On-disk state

Everything lives in `.tiki/` at the project root. In this repo plans, release defs,
changelogs, research, config and hooks are committed to git. The runtime files
`state.json`, `journal.ndjson`, `state.json.lock` and `insights/` are **not** tracked
(`.gitignore`, #307): tracked, every checkout, stash, merge or pull wrote a commit snapshot
over live state. The desktop doctor warns when they are tracked (`trackedRuntimeState`),
and the release-readiness gate no longer needs `state.json` (a CI checkout has none; the
archived, audited plans are the ship evidence).

> **Upgrade note.** In any other clone, the first pull or merge of the commit that
> untracked these files *deletes* the live `state.json` and `journal.ndjson` from disk
> (git removes a file whose deletion it merges). Restore them from the commit before:
> `git show <old-HEAD>:.tiki/state.json > .tiki/state.json` (same for the journal). From
> then on git ignores them. Projects that track them should run
> `git rm --cached .tiki/state.json .tiki/journal.ndjson` in every clone first, or restore
> the same way.

```text
.tiki/
  state.json              activeWork (in-flight entries) + history (completed records)
  journal.ndjson          intent log: step lines {ts, workId, step, event: start|ok|fail|pause|abort|rejected}
                          + prompt-hook lines {ts, event: invoked, command, args, workId?, sessionId}
  insights/findings.ndjson  dropped-step and step-rejected findings (#306)
  insights/drop-cursor.json per-session "invocations already judged" cursor
  config.json             workflow.tests, workflow.autoHeal, parallel execution
  plans/issue-N.json      active plans          plans/archive/   shipped plans
  releases/vX.json        active release defs   releases/archive/ shipped defs
  releases/vX-changelog.md                      release notes (GitHub release body)
  research/*.md           domain notes and scaffold briefs
  onboarding/             scaffold drafts
  hooks/hooks.json        lifecycle hook registry (all samples disabled)
  backups/                state.json snapshots (gitignored)
  state.json.lock         writer lock (transient, gitignored)

Untracked (per machine): state.json, journal.ndjson, state.json.lock, insights/, backups/.
```

### `state.json` (schema: `packages/shared/schemas/state.schema.json`)

```jsonc
{
  "schemaVersion": 1,
  "activeWork": {
    "issue:42": {
      "type": "issue",
      "issue": { "number": 42, "title": "…", "labels": […] },
      "status": "executing",          // pending|reviewing|planning|executing|paused|shipping|completed|failed
      "pipelineStep": "EXECUTE",      // GET|REVIEW|PLAN|AUDIT|EXECUTE|SHIP
      "phase": { "current": 2, "total": 5, "status": "executing", "healAttempts": [] },
      "parallelExecution": null,
      "parentRelease": "v1.2.0",      // set for release children
      "createdAt": "…", "lastActivity": "…",
      "yolo": false, "auditPassed": true, "commit": null, "error": null
    },
    "release:v1.2.0": { "type": "release",
      "release": { "version": "v1.2.0", "issues": […], "currentIssues": […], "completedBranches": […], … },
      "phase": …, "parallelExecution": …, "error": …, … }
  },
  "history": {
    "recentIssues":   [{ "number": 41, "title": "…", "completedAt": "…" }],
    "recentReleases": [{ "version": "v1.1.0", "issues": [40, 41], "tag": "v1.1.0", "completedAt": "…" }],
    "lastCompletedIssue": { "number": 41, … }, "lastCompletedRelease": { "version": "v1.1.0", … },
    "removed": [{ "workId": "issue:43", "removedAt": "…" }]   // Remove tombstones (#311)
  }
}
```

Every field above is declared in the schema and in the Rust structs in `state.rs`; a parity
test (`schema-rust-struct-parity.test.ts`) compares the two field by field, and the structs
carry a `#[serde(flatten)] extra` map so a desktop write keeps fields it does not model.
`packages/shared/fixtures/state-all-fields.json` sets every schema field and is pushed
through the desktop write path in a round-trip test.

Lifecycle "location is truth": a plan or release def in `archive/` is shipped regardless
of any `status` field inside it.

### Plan files (schema: `packages/shared/schemas/plan.schema.json`)

`issue, createdAt, updatedAt, audited, auditedAt, successCriteria[{id, category,
description, kind, check{command, expect, timeoutSeconds}, evidence, redEvidence, verified,
verifiedAt}], phases[{number, title, status, content, verification[], addressesCriteria,
files, dependencies, testFirst, startedAt, completedAt, summary, error}],
coverageMatrix{criterionId: [phaseNumbers]}, lockedFiles[], unlocks[{file, reason, at}],
tddWarnings[], research, notes`.

`evidence`/`redEvidence` are `{method: check|manual, passed, ts, command?, exitCode?,
matched?, timedOut?, durationMs?, outputHash?, tail?, commit?, by?, note?}` (#314). Only
`plan.mjs` writes them, `verified` and `lockedFiles`; a new plan never contains them.

Plans are script-owned end to end (#308): PLAN creates them with `plan.mjs write N --json -`
(full schema validation, issue number must match, `createdAt` filled in), field updates go
through `plan.mjs phase|verify-criteria|red-check|verify-manual|unlock|audited`, and SHIP archives them through
`state.mjs ship-finalize` (or `plan.mjs archive N`). Every one resolves the MAIN repo's
`.tiki` from a linked worktree, so release-wave sub-agents write where the reconciler and
the desktop look. In-place writes refuse a change that adds a schema error (errors a
legacy plan already had do not block it); `plan.mjs validate N` lists them. A guard test
(`artifact-ownership.test.mjs`) fails if a command creates or moves a plan by hand.

### Release definitions

`releases/vX.json` (desktop `TikiRelease` shape: `version, name?, status, issues[{number,
title}], createdAt`, plus `shipped, completedAt` once archived) is owned by
`state.mjs release create|archive` (#312), which resolves the main `.tiki` and runs under
the state lock. `create` leaves an existing def alone and refuses an archived version;
`archive` sets `status: "shipped"`, `shipped: true`, `completedAt` and moves the file to
`releases/archive/`. The desktop's Releases section still creates defs through
`save_tiki_release`.

## 4. Writers

| Writer | Writes | Lock | Validates | Called by |
|---|---|---|---|---|
| `packages/framework/scripts/state.mjs` | `state.json`, `journal.ndjson`, plan `audited` (via `step AUDIT --outcome ok`, refused when the criteria audit fails), plan archive (via `ship-finalize`, refused by the SHIP gate), release defs (`release create\|archive`), `insights/findings.ndjson` (rejections) | `state.json.lock` (steals after 10 s) | transition table + reopen flag; step/status table; enums; release version format | command prose calls **only `step`** for pipeline moves (#306), `ship-finalize` for the SHIP teardown (#307) and `release` for defs (#312). Subcommands: `step`, `ship-finalize`, `release`, `transition`, `get`, `remove`, `append-history`, `journal`, `parallel`, `heal-attempt`, `enrich`, `release-wave`, `findings` |
| `packages/framework/scripts/plan.mjs` | plan create, in-place fields (incl. criteria `evidence`/`redEvidence`/`verified`, `lockedFiles`, `unlocks`, `tddWarnings`), archive; runs success-criteria checks (#314) | none | plan schema (full on `write`; no new errors on updates); criteria audit on `audited`/`red-check` | command prose. Subcommands: `write`, `archive`, `phase`, `verify-criteria [--run]`, `red-check`, `verify-manual`, `unlock`, `abandon`, `audit-check`, `ship-check`, `audited`, `validate` |
| `packages/framework/scripts/lock-hook.mjs` | nothing (exit 2 blocks the tool call) | — | — | **automatically**: `PreToolUse` hook on `Edit\|Write\|MultiEdit\|NotebookEdit`; blocks edits to a plan's `lockedFiles` while the issue is executing at EXECUTE (#314) |
| `packages/framework/scripts/mark-audited.mjs` | `audited`/`auditedAt` | none | — | legacy; folded into `plan.mjs audited` |
| `packages/framework/scripts/reconcile-state.mjs` | `state.json`; release defs (archives a def once every child is completed and the tag exists) | lenient | transition table | **automatically**: `Stop` (with `--detect-drops`) and `SubagentStop` hooks; manually with `--print` / `--dry-run` |
| `packages/framework/scripts/prompt-hook.mjs` | `journal.ndjson` (`invoked` lines) | none (append) | — | **automatically**: `UserPromptSubmit` hook, for every `/tiki:*` prompt (#306) |
| `packages/framework/scripts/detect-drops.mjs` | `insights/findings.ndjson`, `insights/drop-cursor.json` | none (append) | — | `reconcile-state.mjs --detect-drops` on `Stop`, before the reconcile pass |
| `packages/framework/scripts/run-hook.mjs` | nothing (runs user hooks) | — | — | command prose (execute, ship) |
| `packages/framework/scripts/bootstrap-scripts.mjs` | `.claude/tiki/scripts/*` | — | — | plugin `SessionStart` hook |
| `packages/framework/scripts/migrate-stale-artifacts.mjs` | plans, release defs, `state.json` | — | — | one-time (#300), manual |
| Desktop `update_work_status` (`apps/desktop/src-tauri/src/commands.rs`) | `state.json` (Pause/Reset/Remove buttons) | `state.json.lock` (same file and timings as `state.mjs`) | transition table (Pause → paused, Reset → pending); Remove writes a `history.removed` tombstone | desktop UI (the only desktop writer; buttons are disabled for moves the table forbids) |
| Desktop `state_transition` IPC (`apps/desktop/src-tauri/src/state_transition.rs`) | `state.json` | `state.json.lock` | transition table | **no caller in the frontend**; kept in parity with `state.mjs` by tests only |
| Claude via Write/Edit | release changelogs, research docs, scaffold drafts (never plans or release defs since #307/#308/#312) | none | none | command prose |

All writes go through temp file + rename. Each write gets its own temp name
(`state.json.<pid>.<time>.<n>.tmp`), and a rename that Windows refuses with
EPERM/EBUSY/EACCES (a reader has the file open) is retried with backoff (about 1.3 s in
total) before the write fails. `state.mjs remove` also writes a tombstone.

### Transition table

Canonical: `packages/shared/src/types/transitions.ts`, mirrored in `state.mjs` (`LEGAL`)
and `state_transition.rs`, kept equal by a parity test that also checks the #305 edges,
the reopen gate and the step/status table.

| From | Allowed to |
|---|---|
| pending | reviewing, planning, executing, paused, failed |
| reviewing | planning, executing, paused, failed |
| planning | reviewing, executing, paused, failed |
| executing | pending, reviewing, planning, shipping, paused, failed, completed |
| shipping | completed, paused, failed |
| paused | pending, reviewing, planning, executing, shipping |
| failed | pending, reviewing, planning, executing, shipping, completed |
| completed | pending, **only with the explicit reopen flag** (`--reopen`, `TransitionInput.reopen`) |

Same-status moves are always allowed. #305 added `shipping → paused` (SHIP test failure or
blocking pre-ship hook), `failed → shipping|completed` (an issue that failed at SHIP can
still ship), the re-plan / re-review back-edges and the explicit reopen; `executing →
pending` lets the desktop Reset button reset in-flight work (`shipping → pending` stays
refused).

`pipelineStep` is validated against status (`STEP_STATUSES`): GET with `pending`; REVIEW
with `reviewing`; PLAN and AUDIT with `planning`; EXECUTE with `executing` or `completed`;
SHIP with `shipping` or `completed`; every step also with `paused` or `failed`. The check
uses the new step, or the existing one when none is passed. So audit PASS now records
`planning` + `AUDIT`, not `executing` + `AUDIT`.

`step` maps outcomes to statuses: start → the step's in-progress status (as above), ok →
the same except SHIP → `completed` (and AUDIT ok marks the plan audited), fail → `failed`,
pause → `paused`. GET on work that is already tracked and not completed leaves the status
alone. Fail or pause for work with no entry writes an `abort` journal line only.

### The reconciler (`reconcile-state.mjs`)

Runs after every Claude turn and sub-agent turn. On `Stop` it first runs dropped-step
detection (below). Then it derives each active issue's step from artifacts and the
journal, and only ever moves forward:

1. Skips entries with status `failed`, `paused` or `completed` ("frozen").
2. If the issue is in `history.recentIssues`: release children → `completed`;
   standalone entries are **deleted**.
3. If the plan is archived and GitHub says CLOSED: derive SHIP/completed.
4. Otherwise advance to the furthest step implied by plan existence, `audited`,
   `phases[].status`, or a journal `start` line.
5. Bootstrap: create a missing entry from an active plan or a journal line less than
   14 days old, unless the issue is in history or its plan is archived, or a
   `history.removed` tombstone is newer than that plan or journal line (the user removed
   it; newer evidence counts as re-work and still bootstraps). "In history" and
   "archived" only count when the ship is at least as new as the plan or journal line
   (#304: a shipped issue worked on again is re-work, not done). Finally, a candidate
   whose issue GitHub reports CLOSED is not created but tombstoned (#303: a tree left by
   the pre-#307 ship order, with the plan still active and no history record); offline,
   the candidate is kept.
6. Release entries (processed after the issues, #312): lingering entries of shipped
   releases are torn down; otherwise progress is derived from the children (a child is
   completed when its entry says so, or with no entry when it is in history): any child
   started → `executing`/`EXECUTE`, every child completed → `shipping`/`SHIP`, and
   `release.completedIssues` is filled in. When every child is completed AND the tag
   exists, the def is archived, the release and its children are recorded in history and
   the entries are removed. The tag check (`git rev-parse refs/tags/<v>`) is injectable
   (`reconcile(tikiPath, { tagExists })`) and runs only for fully completed releases.

Ship ordering (#307): `ship-finalize` stamps its journal line and tombstone with the
history record's `completedAt`, so no evidence of the work is newer than its ship record
and no bootstrap rule can bring it back. A stray `step … SHIP --outcome ok` after the
finalize is a no-op (`noop` journal line).

`--print` gives a human-readable snapshot of what it would do.

Journal readers used for floors and bootstrap (`readJournalEntries`) skip `invoked`,
`rejected`, `abort` and `noop` lines, so a prompt or a refused step call can never raise a floor
or create an entry.

### Dropped-step detection (#306)

Healing a dropped step hides which command dropped it, so the same bug class kept coming
back under new issue numbers. Detection records it instead:

1. The `UserPromptSubmit` hook (`prompt-hook.mjs`) appends `{event: "invoked", command,
   args, workId, sessionId}` to the journal for every `/tiki:<cmd> [arg]` prompt. It is a
   hook, not prose, so it cannot be skipped. It prints nothing and always exits 0.
2. On `Stop` (not `SubagentStop`, which ends mid-turn), `reconcile-state.mjs
   --detect-drops` calls `detect-drops.mjs` **before** reconciling. For each of this
   session's invocations not yet judged (per-session cursor), it looks for a step line for
   the same work id, at or after the invocation, whose step is one the command must call
   (get→GET, review→REVIEW, plan→PLAN, audit→AUDIT, execute→EXECUTE, ship→SHIP,
   yolo/release→any). None means a `dropped-step` finding in
   `.tiki/insights/findings.ndjson`.
3. `state.mjs step` adds a `step-rejected` finding whenever it refuses a move.
4. `/tiki:version` shows the log through `state.mjs findings` (counts by kind and by
   command/step, newest entries). The desktop Diagnostics panel lists the newest ten
   (`tiki_doctor` → `workflowFindings`), as information, not a warning.


## 5. Distribution

Two channels deliver the framework to a project:

- **Copy install** (desktop "Initialize Tiki here", dogfood): `packages/framework/install.js`
  copies `commands/*.md` → `.claude/commands/tiki/`, `scripts/*.mjs` →
  `.claude/tiki/scripts/`, and adds the `UserPromptSubmit` (prompt-hook), `PreToolUse`
  (lock-hook, matcher `Edit|Write|MultiEdit|NotebookEdit`, #314) and reconciler
  `Stop` (with `--detect-drops`) / `SubagentStop` hooks to `.claude/settings.json`. The
  desktop's own installer (`install_framework` in `commands.rs`) registers the same four
  hooks (`TIKI_HOOKS`; tests pin both to this repo's `.claude/settings.json`). Both
  installers delete Tiki v1 command files from `.claude/commands/tiki/` (#303): only names
  on `LEGACY_COMMAND_NAMES` in `scripts/legacy-files.mjs`, never a current command or a
  user's own file. The desktop parses that list from the embedded script. An orphaned
  `.tiki/state/current.json` (the v1 state view, read only by v1 commands) is reported,
  not deleted. When a v2 command is retired, add its name to that list.
- **Plugin** (`/plugin install`): `packages/framework/.claude-plugin/plugin.json` +
  `packages/framework/hooks/hooks.json`. Because `${CLAUDE_PLUGIN_ROOT}` does not expand
  inside command bodies, a `SessionStart` hook (`bootstrap-scripts.mjs`) copies the scripts
  to `.claude/tiki/scripts/` so the hard-coded paths in commands resolve (#268).

Every command calls scripts by the project-relative path `node .claude/tiki/scripts/<x>.mjs`.
In this repo, `.claude/commands/tiki/` and `.claude/tiki/scripts/` are byte-identical to
the sources; a guard test (`commands-sync`) enforces that.

## 6. Desktop app

```text
.tiki/ ──notify (recursive on .tiki + non-recursive on the project root,
         100 ms trailing debounce, 5 s heartbeat)──▶ watcher.rs
          ▶ emits tiki-file-changed {stateChanged | planChanged n | releaseChanged v
                                     | researchChanged f | rescan}
          ▶ useTikiFileSync.ts re-reads via IPC (get_state / load_tiki_releases /
            list_research_docs), each read guarded by runGuardedLoad
          ▶ tikiStateSync.ts pushes into Zustand tikiStateStore (+ tikiSyncStatusStore)
          ▶ utils/workDisplay.ts derives every view through deriveDisplayStatus
          ▶ sidebar (TikiSyncStatus, StateSection, IssuesSection), KanbanBoard, IssueDetail,
            dependency graph render
also: 15 s get_tiki_fingerprint poll + focus/visibility re-read ──▶ the same guarded reads
```

- **Backend** (`apps/desktop/src-tauri/src/`): `watcher.rs` (file watching, fingerprint),
  `state.rs` (serde types with lenient legacy shims), `state_load.rs` (per-entry
  `activeWork` loader behind `get_state`), `fs_utils.rs` (`read_json_resilient`: 3 tries,
  25 ms apart; `atomic_write` with unique temp names; `with_state_lock`), `commands.rs` (IPC: state, plans, releases, doctor,
  project switching, init; `resolve_tiki_path` is the one place an IPC `tiki_path`
  becomes a path, and it errors when the path is missing instead of using the process
  cwd, #313), `github/` (all GitHub access through `gh`), `terminal/` (PTY),
  `state_transition.rs` (typed transitions, unused by the UI), `drift_harness_tests.rs`.
- **Frontend** (`apps/desktop/src/`): feature folders under `components/` (layout,
  sidebar, terminal, kanban, detail, dependencies, releases, settings, recovery, work),
  Zustand stores in `stores/`, and the derivation layer in `utils/`. Every `.tiki` path
  is built by `utils/tikiPath.ts` (`tikiPathFor(project)`, forward slash, `undefined`
  without a project so the caller skips the IPC call). Guard tests on both sides
  (`tikiPathGuard.test.ts`, `ipc_path_guard.rs`) fail on inline `.tiki` path building,
  hand-rolled `tiki_path` handling, or a process-cwd read outside the startup allowlist
  (the stale `.tmp` sweep and the first watcher start in `app.rs`/`watcher.rs`).
- **Derivation** (#222, #310): `utils/deriveDisplayStatus.ts` is the one status selector
  (state + history + GitHub). `utils/workDisplay.ts` feeds it for every surface: the Active
  Work sidebar card, the issue list row, the kanban board (`buildBoardColumns`), the
  detail panel and the dependency graph. A guard test (`displayStatusGuard.test.ts`) fails
  if a component reads `work.status` or the `phase.current/total` pointer itself, and
  `sidebarKanbanAgreement.test.ts` checks that sidebar, issue list and board agree on
  every golden fixture. `utils/releaseDisplayStatus.ts` uses file location only.
  - **Anomalies** carry an `anomalyKind`: `github-open-while-done`,
    `github-closed-in-flight` (in flight in Tiki, closed on GitHub; `shipping` excluded
    because ship closes before teardown), `reopened`, `stale`. The sidebar shows a Fix
    button (`anomalyFix`: open the issue, `/tiki:ship N`, or `/tiki:get N`); the board
    shows a badge.
  - **Board membership**: the fetched GitHub list is open-only and capped, so
    `hooks/useActiveWorkSources.ts` fetches missing `activeWork` issues by number
    (`fetch_github_issue_by_number`) and the board unions them in (a placeholder card
    until the fetch lands). Completed-status entries missing from history still get a
    Completed card. In-flight entries outrank history (#304).
  - **Phase N/M** (#246) is the plan file's completed count (`deriveExecuteProgress`,
    the same count as the dependency graph); `activeWork.phase` is only a fallback when
    no plan exists. Plans reload on the per-issue plan nonce (`planChanged` events), in
    the sidebar, the board and `IssueDetail`.
- **Watcher** (`watcher.rs`, #309): paths are classified relative to the `.tiki` root, so
  a project under a folder named `backups`, `releases` or `research` still gets correct
  events. `.tiki` itself is watched from the project root, so deleting and recreating it
  (git checkout) or renaming a new directory into place re-attaches the recursive watch
  and emits `rescan`. Watch errors, notify rescan events, and a whole `plans/`,
  `releases/` or `research/` folder being created, removed or renamed also emit `rescan`
  and restart the watch. A heartbeat fingerprints `.tiki` every 5 s; if it changed with
  no event, the watch is presumed dead (notify's Windows backend stops silently on
  unknown errors), restarted, and `rescan` emitted. A project folder without `.tiki` is
  accepted by `switch_project`, which always stops the old watcher first; the new one
  waits for `.tiki` to appear.
- **Refresh** (`useTikiFileSync.ts`, `utils/tikiResync.ts`): besides watcher events, a
  15 s poll calls `get_tiki_fingerprint` (names, sizes and mtimes per area, plus a content
  hash of `state.json`) and reloads only the areas that changed, so edits made while the
  watcher is down are picked up within 15 s. Window focus and the document becoming
  visible re-read state and releases. `rescan` re-reads state, releases and research and
  bumps every plan nonce.
- **Ordering and project switches** (`utils/tikiStateSync.ts`): every read takes a
  per-channel sequence token; a response is applied only if it is still the newest for
  its channel and for the current project. A real project switch clears activeWork,
  history, releases, research and the sync status before the new project's read returns;
  a `null` state (no `state.json`) also clears the board.
- **Failures**: a failed reload keeps the last good data, sets a per-channel failure in
  `tikiSyncStatusStore`, shows a "Stale" banner at the top of the sidebar
  (`TikiSyncStatus`) and toasts once per failure streak. The poll retries failing channels
  every 15 s; success clears the marker. `get_state` still errors (and opens the recovery
  dialog) only when `state.json` isn't a JSON object or its non-`activeWork` part can't be
  read at all.
- **Per-entry parsing** (`state_load.rs`): `activeWork` is parsed one entry at a time. An
  entry with an unrecognized `pipelineStep` is kept with the step dropped (and a warning);
  any other bad entry is returned in `invalidWork` and shown as an "Unreadable" error card,
  while the other entries render normally. A malformed `history` is dropped with a
  warning. The enums have no `#[serde(other)]` fallback on purpose: the round-trip writers
  (`update_work_status`, `state_transition`) would then rewrite unknown values as
  `"unknown"`; tolerance belongs on the read path only.
- **Doctor** (Settings → Diagnostics, manual): state validity, release location drift,
  stale active plans/defs, hook and script presence, with Fix buttons; Tiki v1 leftovers
  (`legacyArtifacts`: v1 command files are a warning, an orphaned
  `.tiki/state/current.json` is info, #303); the workflow findings log
  (`workflowFindings`, #306).

## 7. Reliability: what protects state today, and what doesn't

Protection layers, in the order they act:

1. Command prose asks Claude to run one `state.mjs step` call per step boundary, with a
   stop rule after it and a literal fail/pause call at every failure branch (can still be
   skipped).
2. `state.mjs step` validates the move (table, reopen flag, step/status) and journals +
   writes atomically under a lock (only if called).
3. The `UserPromptSubmit` hook records every `/tiki:*` invocation, and the `Stop` hook
   turns "invoked but no step call" into a `dropped-step` finding (deterministic).
4. The reconciler derives forward progress on every turn (does not invent failure or
   pause, cannot see GitHub closures without an archived plan); release progress is
   derived from the children (#312).
5. The desktop re-reads on file events, a 15 s fingerprint poll and window focus; the
   watcher restarts itself on errors, `.tiki` replacement and a failed heartbeat (#309).

6. Doctor: the desktop runs `tiki_doctor` when a project loads and shows a toast with an
   "Open Diagnostics" action for stale release defs, stale active plans and tracked
   runtime state (#312); the full report stays in Settings → Diagnostics. The drift
   harness runs at test time.

The structural reasons state still drifts, with evidence, are tracked in
[REVIEW-2026-12.md](REVIEW-2026-12.md). In one line: completion is **reported** by the
actor in several places and reconciled by partial backstops; nothing **derives** state
end-to-end or notices when a report was dropped.

## 8. Tests and guards

| Suite | Runs with | Covers |
|---|---|---|
| `packages/shared` (vitest) | `pnpm test:ts` | types, `canTransition`, schema↔Rust enum parity |
| `packages/framework/__tests__` (node:test) | `pnpm test` | shims, reconciler, hook runner, executable criteria / red check / lock hook / SHIP gate (`executable-criteria.test.mjs`), source-scan guards (commands-sync; command coverage: step pairings, no raw transition/journal calls, fail/pause at every error branch, stop rule after every shim block; plugin distribution, release readiness), `step` / prompt-hook / drop-detection (`step-boundary.test.mjs`), drift harness |
| `apps/desktop` (vitest) | `pnpm test:ts` | stores, derivation, kanban routing, drift fixtures, read-path recovery (`tikiReadPath.test.ts`), components in jsdom (`*.dom.test.tsx`) |
| `apps/desktop/src-tauri` (cargo) | `pnpm test:rust` | state format compatibility, per-entry state loading, transitions, fs utils, drift fixtures through IPC, live watcher recovery against a temp dir |

Golden fixtures: `packages/shared/fixtures/tiki-workspaces/` (12 workspaces; `evidence-criteria` pins the #314 evidence rule) and
`packages/shared/fixtures/transition-mutations.json`. They assert static snapshots at three
layers; there is no test with a live watcher, concurrent writers, or a real command run.

## 9. Design decisions that still hold

1. **GitHub is the source of truth** for the work itself (issues, milestones, PRs).
2. **Fresh context per phase**: EXECUTE runs each phase in its own sub-agent; summaries
   carry forward as text.
3. **State keyed by work id** (`issue:N`, `release:vX`), not by terminal, so several
   terminals can run different issues at once.
4. **Node built-ins only** for framework scripts (the Windows pnpm junction problem makes
   dependencies expensive).
5. **Location is truth** for shipped plans and release defs.
