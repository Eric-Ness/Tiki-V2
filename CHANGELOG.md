# Changelog

All notable changes to Tiki are recorded here. Per-release detail (with per-issue summaries) lives in `.tiki/releases/v*-changelog.md` and at <https://github.com/Eric-Ness/Tiki-V2/releases>.

This project loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Fixed
- A release can no longer come out without the update entry of one platform, as v1.1.5 first did for Macs with Apple chips. The list is written once, after all builds (`scripts/write-update-list.mjs`), and the release stays a pre-release, which the app does not offer, until every platform is there.

---

## [v1.1.5] — 2026-12-31

Terminal and state fixes, and 100% test coverage. Full detail: [`.tiki/releases/v1.1.5-changelog.md`](.tiki/releases/v1.1.5-changelog.md).

### Fixed
Bugs found while testing the code that had no tests yet:
- The last piece of a burst of terminal output shows at once. It could stay hidden until the shell printed something else.
- On Windows, a shell that ends by itself (`exit`, a crash) is reported as exited, with its exit code. Nothing noticed before. The pane no longer shows "Connecting..." over a shell that has ended, and says so when a shell could not start.
- A terminal hidden just as it opens no longer stays on "Connecting...", one closed just as it opens no longer leaves a shell running, and a shell that failed to start is no longer marked ready.
- The "Resume Conversation" banner waits until the shell exists. Its command could be lost.
- Splitting a terminal that is no longer there does not move the focus to a pane that does not exist.
- Pressing Escape during a keyboard drag on the board puts the card back. It stayed "in the air".
- The dependency graph no longer draws a line to an issue that is still loading.
- The issue form shows "Loading..." while it looks up the branch.
- Saving a Claude session key that contains a line break shows an error. It crashed the command.
- Restoring a state backup reads it before old backups are cleaned up, which could delete the one being restored.
- `state.mjs` gives up with an error on an old lock file it cannot delete. It tried forever.
- The reconciler keeps the journal when it cannot save the state. The record of those steps was lost.
- `plan.mjs verify-criteria --run` reports a check it cannot start as failed. It crashed.
- `pnpm evals --json` exits with 1 when something fails, and `pnpm version-bump` no longer reports success after a failure.

### Removed
- Desktop components that nothing used: `Header`, `RateLimitIndicator`, `AppLayout`, `MainContent`, `Sidebar`, `DetailPanel` and the sidebar `ReleaseCard`.

### Tests
- Every line, branch and function of the desktop frontend, `packages/shared` and the framework scripts is tested, and every line of the Rust backend except `app.rs`, which needs a running window. `pnpm test:coverage` measures all four. CI fails below 100%, or 99% for Rust, where a compiler update can change what counts as a line.

---

## [v1.1.4] — 2026-12-26

Desktop fixes: splitting a terminal keeps its shell running, and component tests cover 96% of the frontend's lines. Full detail: [`.tiki/releases/v1.1.4-changelog.md`](.tiki/releases/v1.1.4-changelog.md).

### Fixed
Desktop bugs found while writing the component tests:
- Splitting a terminal pane that already has a neighbour no longer crashes the terminal view ("Previous layout not found for panel index 2").
- Splitting a terminal pane, or closing the pane next to it, no longer restarts its shell. A Claude session running there was killed. The pane also keeps its scrollback and its "Resume Conversation" command.
- "Reopen Issue" reopens the issue. It ran the close command. A failed close or reopen now shows an error.
- An armed "Confirm Close", a half-written comment and an open plan editor no longer carry over to the next issue you select.
- The detail panel no longer shows the previously fetched issue while another one loads, or for good when that load fails.
- After a project switch, a late answer for the previous project is ignored in the issue, pull request, release and research lists, the workflow settings, diagnostics and the greenfield checklist. The workflow settings form could show, and save, another project's values.
- Shift+click range selection includes the issue you clicked (sidebar and board).
- Enter and Space work on the buttons and checkboxes inside issue, project, active-work and board cards. The card swallowed them.
- Renaming a release removes the old file and reports a failed save. It is refused when the version already exists (`1.3` and `v1.3` count as one), or when the release has shipped or is being worked on. The backend checks this under the state lock.
- Editing a shipped release keeps it in the archive, with its completion date.
- The dependency graph no longer stays on "Loading issue data..." when you pick an empty release mid-load, and picks a release again after a project switch.
- Linked pull requests match the whole issue number: #12 is no longer listed for issue 1.
- The plan editor cannot give two success criteria the same id.
- Terminals of a project that is not in front keep their status up to date, and the split button's tooltip names the right shortcut.
- A Claude session key that cannot be saved shows the error.

### Tests
- Component tests for the desktop with jsdom and Testing Library (`src/components/__tests__/*.dom.test.tsx`), and `pnpm -C apps/desktop test:coverage`. Desktop frontend line coverage: 34% → 96%.

---

## [v1.1.3] — 2026-12-26

Three desktop fixes, a cleaner plugin hook, and many more tests. Full detail: [`.tiki/releases/v1.1.3-changelog.md`](.tiki/releases/v1.1.3-changelog.md).

### Fixed
- The plugin's SessionStart hook (`bootstrap-scripts.mjs`) installs its scripts at the project root. It used the session's current folder, so a session started or resumed in a subfolder got a stray `.claude/tiki/scripts/` there. In a subfolder it now prints where to run the scripts from.
- Desktop: closing a terminal pane inside a nested split now closes it. The close button did nothing there, because the change was dropped one level up the split tree.
- Desktop: the "Phase N/M completed" toast names the phase that finished, not the one that just started.
- Desktop: removing a work item by hand no longer shows an "Issue #N shipped" toast. The toast now needs a new completion record in history.

### Tests
- Line coverage: `packages/shared` 59% → 99%, desktop frontend 19% → 34% (all source files counted). New tests cover the stores, saved-state migrations, the `.tiki` sync hooks, the updater, dependency-graph logic, sidebar and board cards, and the command palette's actions.

---

## [v1.1.2] — 2026-12-15

Update the framework from the terminal. Full detail: [`.tiki/releases/v1.1.2-changelog.md`](.tiki/releases/v1.1.2-changelog.md).

### Added
- `/tiki:update` (`update-framework.mjs`, #325): update the framework from the terminal. It finds how Tiki is installed (the Claude Code plugin, a copy install in `.claude/commands/tiki/`, or both), compares with the latest GitHub release, updates the plugin, and refreshes the project's scripts from the new plugin at once (or re-runs its `install.js` for a copy install). `--check` only reports. A restart is still needed before the new commands load.
- `/tiki:version` now points to `/tiki:update` when an update is available.

---

## [v1.1.1] — 2026-12-15

Install without the desktop, an eval suite for the framework's state rules, and three completion gates from the unlazy skill. Full detail: [`.tiki/releases/v1.1.1-changelog.md`](.tiki/releases/v1.1.1-changelog.md).

### Added
- Eval suite (`pnpm evals`, `packages/framework/evals/`): 13 framework invariants (`scripts/invariants.mjs`) checked against every golden fixture and against 8 scenarios that replay past state bugs through the real scripts. Every invariant has a mutation test proving it can fire. `/tiki:version` and the release-readiness gate now run the invariants. It found two problems on day one: desktop Reset is undone by the next reconcile (#320, kept as a known failure) and the reconciler derives EXECUTE from an unaudited plan (#321).
- Framework-only install without the desktop app: a `.claude-plugin/marketplace.json` at the repo root makes `claude plugin marketplace add Eric-Ness/Tiki-V2` + `claude plugin install tiki@tiki-v2` work (the old README line `/plugin install tiki@Eric-Ness/Tiki-V2` never could: the part after `@` must be a marketplace name).
- `/tiki:init` (`init-project.mjs`): set up Tiki in the current project from the terminal. Seeds `.tiki/state.json` and `config.json` if absent, appends Tiki's runtime files to `.gitignore`, checks git, the remote and `gh`. Idempotent.
- From the unlazy skill, three completion gates:
  - **Checks that cannot fail are refused at AUDIT.** Fixed output (`echo ok`), a masked exit code (`|| true`, `; exit 0`), a pipe into `tail`/`head`/`tee` without `pipefail`, or an `expect` that matches empty output is an error; a generic `expect` such as `ok` is a warning.
  - **`plan.mjs abandon N SC --reason --by`**: the honest way out of a criterion that cannot be met in this issue. Only the user decides it; the criterion is never verified, the checks skip it, and SHIP lists it as a handoff in the report and close comment instead of blocking. The desktop checklist shows it as an "abandoned" chip.
  - **Requirements inventory.** REVIEW lists every required outcome of the issue; the plan stores it in `requirements`, and AUDIT refuses one that maps to no criterion without an `outOfScope` reason. Out-of-scope requirements become SHIP handoffs.
  - Two more invariants (15): `abandoned-not-verified`, `requirements-covered`.

### Fixed
- A plan saved from the desktop's plan editor lost every field the editor does not edit (`audited`, `lockedFiles`, `unlocks`, `notes`, ...): an audited plan went back to unaudited and the test lock was switched off. The editor draft now carries the whole plan and the Rust plan structs keep unknown fields.
- `state.mjs release archive` now records the release in `history.recentReleases` (#317).
- The desktop's "Initialize Tiki here" wrote a starter `.gitignore` that told users to commit `.tiki/state.json`, contradicting #307; it now ignores the same runtime files as `/tiki:init` (parity test).

---

## [v1.1.0] — 2026-12-15

Reliability release from the December 2026 review (epic #315): deterministic write side, self-recovering desktop, evidence-gated verification. Full detail: [`.tiki/releases/v1.1.0-changelog.md`](.tiki/releases/v1.1.0-changelog.md).

### Upgrade note
- `.tiki/state.json` and `.tiki/journal.ndjson` are no longer tracked (#307). Pulling or merging this change **deletes them from disk** in any clone that had them tracked. Before pulling, copy them aside, or afterwards restore with `git show <previous HEAD>:.tiki/state.json > .tiki/state.json` (and the same for the journal).

### Fixed
- **Re-worked issues no longer vanish** (#304). An issue that shipped and is worked on again outranks its old history record: the reconciler heals it forward instead of deleting it, its journal survives pruning, and the kanban keeps it in its in-flight column. New `reworked-shipped-issue` golden fixture at all three harness layers.
- **Failure and pause can be recorded** (#305). The transition table gains `shipping → paused`, `failed → shipping|completed`, re-plan/re-review edges, `executing → pending` (desktop Reset) and an explicit `completed → pending` reopen; step and status are validated together. Every command failure branch now records fail/pause.
- **Desktop read path recovers on its own** (#309). Watcher heartbeat and restart (including `.tiki` delete/recreate), a 15 s fingerprint poll plus focus re-read, per-entry `activeWork` parsing with error cards, store clearing on project switch, and a "Stale" banner when a reload fails.
- **One status everywhere** (#310). Sidebar, issue list, kanban, detail and dependency graph all derive through `deriveDisplayStatus`; phase N/M comes from the plan; a "closed on GitHub while in flight" anomaly replaces vanished cards.
- **Desktop writes are safe** (#311). Pause/Reset/Remove take the state lock, follow the transition table, keep every field (unknown ones included) and leave a tombstone the reconciler honours. Unique temp names and EPERM retry for every writer; plans are schema-checked on write.
- **Ship tears down before it commits** (#307). `state.mjs ship-finalize` does history + remove/complete + plan archive in one call, before `git commit`, so a ship leaves a clean tree and nothing to resurrect.
- **Plans and release defs are script-owned** (#308, #312). `plan.mjs write|archive` and `state.mjs release create|archive` resolve the main `.tiki` from release worktrees; `--parent-release` is passed through; the reconciler derives release progress from its children and archives finished releases; the desktop runs doctor checks on project load.
- **One `.tiki` path resolver** (#313). Frontend `tikiPathFor` and Rust `resolve_tiki_path`, which errors instead of silently using the process cwd; guard tests on both sides.
- **Tiki v1 leftovers are cleaned up** (#303). The installer removes v1 command files (the only readers of the never-written `state/current.json`), the doctor and `/tiki:version` flag leftovers, and the reconciler no longer resurrects issues GitHub reports closed.

### Added
- **`state.mjs step`**, the single per-step boundary call commands use, plus dropped-step detection (#306): a `UserPromptSubmit` hook journals every `/tiki:*` call and the `Stop` hook records a finding when a command skipped its step call. Findings show in `/tiki:version` and the desktop Diagnostics panel.
- **Independent verification** (#314, slices 2-5 of `docs/SELF-IMPROVEMENT.md`). Success criteria can be `kind: auto` with an executable `check: {command, expect}`; AUDIT rejects auto criteria without one. `plan.mjs red-check` runs the checks before implementation and records failing evidence (`workflow.verification.tdd: required|preferred|off`, default `preferred`). A `PreToolUse` hook locks the test-first files while the issue executes. `verify-criteria --run` sets `verified` only from stored passing evidence, and SHIP (`ship-check` and `ship-finalize`) refuses without it. The desktop checklist shows the evidence. Checks run plan-authored shell commands, with a timeout and an output cap.

### Changed
- Completed phases no longer mark a criterion verified (#314). Legacy criteria (no `kind`) still display with the old phase rule in the desktop, but re-running `verify-criteria` on an old active plan clears stored `verified` flags that no evidence backs.

---

## [v1.0.1] — 2026-07-02

Reliability release ending the recurring "state file out of sync with the desktop" drift class: a one-time cleanup of ~130 stranded artifacts, durable doctor checks, and a golden-fixture drift harness. Full detail: [`.tiki/releases/v1.0.1-changelog.md`](.tiki/releases/v1.0.1-changelog.md).

### Fixed
- **One-time artifact migration** (#300). Idempotent `migrate-stale-artifacts.mjs` (`--dry-run`, backup + manifest first) archived 118 stale plan files, moved 11 stranded release defs, and cleaned 5 ghost entries.

### Added
- **Doctor: stale active-location artifact detection + Fix actions** (#301). `tiki_doctor` reports `staleActivePlans` and flags active-location release defs, with per-row fixes in the Diagnostics panel.
- **State-vs-desktop drift harness** (#302). Nine golden fixture workspaces asserted at three layers (state shim, desktop derivation, IPC), including four drift-injection classes taken from #300.

### Notes
- Tests: shared 135 / desktop 350 / framework 186 / cargo 112. No user-facing feature changes.

---

## [v1.0.0] — 2026-06-14

**Greenfield onboarding.** Go from a blank folder to a working, GitHub-wired project with a scoped backlog, without leaving the app. Full detail: [`.tiki/releases/v1.0.0-changelog.md`](.tiki/releases/v1.0.0-changelog.md).

### Added
- **Blank-folder initialization** (#283, #285). Add Project on an empty directory now offers **"Initialize Tiki here"** instead of dead-ending — installs the framework, seeds `state.json`, writes a starter `.gitignore`, and `git init`s the repo (new `init_tiki_project` + a git-write layer, every spawn through the sanctioned `hidden_command`).
- **Greenfield readiness checklist** (#284). A Settings panel reports framework / state / git repo / remote / `gh` auth / `.gitignore` status, each with a per-row **Fix** (new `check_greenfield_readiness`).
- **Guided GitHub repo creation** (#287, #295, #298, #299). After init, Tiki offers to create the GitHub repo once the new project is focused and its terminal is ready, with a **Public/Private** chooser, then wires `origin` (`gh repo create --source=. --remote=origin --<visibility>`).
- **`/tiki:scaffold`** (#289, #290, #291). A conversational command that interviews a new project into a brief, drafts a small spine of epics → issues (success criteria + dependency edges), reviews it, and — only on explicit confirm — pushes them to GitHub via an idempotent two-pass create, grouped into a release.
- **`/tiki:claudemd`** (#294). Generates a project `CLAUDE.md` from the scaffold brief, with no re-interviewing.

### Fixed
- **Terminal state persists across project switches** (#296). Terminals no longer reset when you switch projects — each visited project's instances stay mounted.

### Notes
- Project/language starter templates (#293) are deferred to a later release.
- Full per-release detail for every version lives in `.tiki/releases/<tag>-changelog.md` and on the [Releases page](https://github.com/Eric-Ness/Tiki-V2/releases).

---

## [v0.9.4] — 2026-06-13

Epic 3, "Guards that test behavior": guards and abstractions against recurring bug meta-patterns, plus a lint cleanup. Full detail: [`.tiki/releases/v0.9.4-changelog.md`](.tiki/releases/v0.9.4-changelog.md).

### Added
- **Kanban feedback on every drag** (#280). Drags the board can't dispatch now toast "drive it from the terminal"; the move table is parity-tested against the canonical transition table.
- **Pending visual verifications checklist** (#281). Diagnostics lists unverified manual success criteria from shipped plans; release readiness soft-warns about them.

### Changed
- **Behavior-level guard tests** (#278). Every IPC struct is serde round-tripped; raw `Command::new` is banned outside the `CREATE_NO_WINDOW` wrapper.
- **Declined abstractions built** (#279). One `compareSemver`, one `resolve_tiki_path`, and an ESLint rule for inline `?? {}` / `?? []` in selectors and hook deps.
- **Lint clean and gated in CI** (#282).

---

## [v0.9.3] — 2026-06-13

Two structural epics retiring the longest-standing reliability bug classes: the pipeline self-heals from dropped transitions, and the state shim has no unvalidated escape hatches. Full detail: [`.tiki/releases/v0.9.3-changelog.md`](.tiki/releases/v0.9.3-changelog.md).

### Fixed
- **Plugin-only installs now track state** (#268). A plugin `SessionStart` hook bootstraps the scripts into the project; `tiki_doctor` reports unresolved installs.
- **Skipped phases render correctly** (#274). Rust `PhaseProgressStatus` gained `Skipped` instead of coercing it to `Completed`.

### Added
- **Self-healing reconciler** (#270, #271). Bootstraps missing `activeWork` entries from recent plans, derives SHIP from archived plan + closed issue, and reconciles `release:*` entries.
- **Intent journal** (#272). Each command appends a `.tiki/journal.ndjson` line first, so pipeline position can be reconstructed from journal + artifacts.

### Changed
- **Schema-authoritative types** (#274). Schema-to-TS and schema-to-Rust parity tests fail CI on drift.
- **Complete shim mutation surface** (#275). Every direct JSON write now has a validated `state.mjs`/`plan.mjs` subcommand; escape hatches deleted and guarded.
- **Release status single-source** (#276). Directory location is the sole truth for completion; new "Normalize archived releases" Diagnostics action and readiness warning.

---

## [v0.9.2] — 2026-05-25

Dependency-graph UX papercuts: auto-fit, smoother hover, and success criteria that survive completion. Full detail: [`.tiki/releases/v0.9.2-changelog.md`](.tiki/releases/v0.9.2-changelog.md).

### Changed
- **Graph auto-fits to view** (#266) on first load and release switch, keyed on the node set so live updates don't move the viewport.
- **No more node hover flicker** (#266). Node components are memoized.

### Fixed
- **Success criteria vanish after an issue ships** (#266). Plan lookup now falls back to `.tiki/plans/archive/`.

---

## [v0.9.1] — 2026-05-25

Desktop performance pass: faster cold start and lower terminal latency. Full detail: [`.tiki/releases/v0.9.1-changelog.md`](.tiki/releases/v0.9.1-changelog.md).

### Changed
- **Faster cold start** (#263). Code-split production bundle (`manualChunks` plus `React.lazy` views); the ~1.5 MB chunk drops to a ~192 kB entry.
- **Lower terminal latency** (#264). One process-wide terminal listener dispatches by id, and PTY coalesce/idle timings were tightened.

---

## [v0.9.0] — 2026-05-25

**Tiki Doctor**: a read-only `.tiki/` workspace health check in the desktop app, catching drift like the stale-"active" release class (#259). Full detail: [`.tiki/releases/v0.9.0-changelog.md`](.tiki/releases/v0.9.0-changelog.md).

### Added
- **`tiki_doctor` backend command** (#261). Returns a `DiagnosticsReport` covering framework version, `state.json` validity, release location/status checks, history-to-JSON parity gaps, and reconciler-hook state.
- **Settings → Diagnostics panel** (#262). Pass/warn/info indicators with Refresh; warnings fire only on genuine drift.

---

## [v0.8.2] — 2026-05-24

Fixes shipped releases not showing as completed, and gates releases behind a full test run. Full detail: [`.tiki/releases/v0.8.2-changelog.md`](.tiki/releases/v0.8.2-changelog.md).

### Fixed
- **Shipped releases show as "completed"** (#259). `archived` was `skip_serializing`, which stripped it from the IPC payload so the UI fell back to stale on-disk `status`.

### Changed
- **Full test gate before publishing.** The release workflow runs typecheck, build, all test suites, and clippy before any installer is built.

---

## [v0.8.1] — 2026-05-24

Single-fix release for stale release badges. Full detail: [`.tiki/releases/v0.8.1-changelog.md`](.tiki/releases/v0.8.1-changelog.md).

### Fixed
- **Shipped releases no longer show a stale `active` badge** (#258). The file-watcher reload called `load_tiki_releases` without `includeArchived` and replaced the whole list mid-ship.

---

## [v0.8.0] — 2026-05-24

The dependency graph gets more informative: per-node progress and a live success-criteria panel. Full detail: [`.tiki/releases/v0.8.0-changelog.md`](.tiki/releases/v0.8.0-changelog.md).

### Added
- **Durable phase progress (N/M) on every node** (#256), derived from the on-disk plan so it survives shipping.
- **Live success-criteria panel on node click** (#257). Checklist ticks off with an `N/M verified` count as phases complete.

### Changed
- Wired up the previously dead `planChanged` watch event so plan writes re-read only the changed plan; criteria markup is now shared with the issue detail panel.

---

## [v0.7.8] — 2026-05-24

Completed releases are no longer detail dead ends. Full detail: [`.tiki/releases/v0.7.8-changelog.md`](.tiki/releases/v0.7.8-changelog.md).

### Added
- **Rich detail for completed releases** (#255). Clicking a shipped release opens the Tiki release detail instead of the bare GitHub panel; new `read_release_changelog` and `fetch_github_release_url` commands.

### Changed
- `archived` is derived from file location (`releases/archive/`), not `status`, and never persisted.

---

## [v0.7.7] — 2026-05-23

Terminal prompt-row fix plus a reconciler diagnostic. Full detail: [`.tiki/releases/v0.7.7-changelog.md`](.tiki/releases/v0.7.7-changelog.md).

### Fixed
- **Terminal bottom prompt row stays visible after output/resize** (#254). The output path re-pins the viewport to the bottom after writes.

### Added
- **`reconcile-state.mjs --print` doctor** (#253). Read-only recorded-vs-derived pipeline step report.

---

## [v0.7.6] — 2026-05-22

The pipeline-tracking reconciler now works in any installed project, via whichever channel installed the framework. Full detail: [`.tiki/releases/v0.7.6-changelog.md`](.tiki/releases/v0.7.6-changelog.md).

### Added
- **Two-channel reconciler distribution** (#251). The plugin ships `hooks/hooks.json` with `Stop` + `SubagentStop` hooks; copy installs write scripts to `.claude/tiki/scripts/` and register the hooks idempotently in `.claude/settings.json`.

### Changed
- Plugin renamed `tiki-framework` to `tiki` so commands namespace as `/tiki:*`.
- Command files reference scripts at `.claude/tiki/scripts/`, with a direct-JSON fallback for plugin-only projects.

### Notes
- The reconciler hooks require approval in Claude Code before they run.

---

## [v0.7.5] — 2026-05-22

Fixes the recurring desktop pipeline freeze mid-run by replacing advisory "report" tracking with a state reconciler. Full detail: [`.tiki/releases/v0.7.5-changelog.md`](.tiki/releases/v0.7.5-changelog.md).

### Fixed
- **Pipeline freezes mid-run / status desync** (#244). Intermediate REVIEW/PLAN/AUDIT/EXECUTE transitions were silently dropped.
- **`/tiki:audit` could not record its own step** (#247). `audit.md` lacked `Bash` in its tool list.

### Added
- **State reconciler + enforcement hook** (#245). `reconcile-state.mjs` derives `pipelineStep`/`status`/`phase` from on-disk artifacts, wired as `Stop` + `SubagentStop` hooks; plans now carry `audited`/`auditedAt`.
- **Stale-tracking anomaly** (#246). Detail badge shows "Pipeline stalled" when in-flight work stops advancing.
- **Runtime reconciliation tests** (#248). 14 fixture tests, including a drop-resilience proof.

### Changed
- **Unconditional transitions** (#247). Every step emits its transition; double-emit is a safe no-op.
- **Stable file-sync subscription** (#249). The `tiki-file-changed` listener keys on project path.

### Notes
- Reconciler enforcement applied only in the Tiki repo until distribution shipped in v0.7.6 (#251).

---

## [v0.7.4] — 2026-05-22

Maintainability release: a structural deep-dive backlog of god-files, duplication, and missing tests, with no user-facing behavior changes. Full detail: [`.tiki/releases/v0.7.4-changelog.md`](.tiki/releases/v0.7.4-changelog.md).

### Fixed
- **PhaseStatus type drift** (#231). The desktop dropped canonical `skipped`; it now sources the types from `@tiki/shared`.

### Changed
- **De-duplicated the workflow command files** (#230) across three drifted trees.
- **Split `github.rs`** (#233) into a `github/` module with 13 new parse tests.
- **Decomposed `App.tsx`** (#234) into three hooks; the bulk-YOLO cascade is now a pure, tested function.
- **Extracted `config.rs`** (#235) from `commands.rs`.
- **Cross-language transition parity tests** (#232) for the Node shim and Rust mirror.
- **Desktop view-model types derived from `@tiki/shared`** (#237), so shape changes become compile errors.

---

## [v0.7.3] — 2026-05-22

Release-tooling fix, dogfooded by its own release. Full detail: [`.tiki/releases/v0.7.3-changelog.md`](.tiki/releases/v0.7.3-changelog.md).

### Changed
- **`version-bump.mjs` now also bumps `.tiki/.framework-version`** (#229). The script skipped the 5th version file the release process tracks, so it went stale after every `pnpm version-bump` (v0.6.0 → v0.7.2) and was fixed by hand each release. Now a 5th entry in `files[]`; the file is plain text so its `update()` rewrites it wholesale (no trailing newline, no spurious diff). v0.7.3's own bump moved all 5 files in one invocation — the live acceptance test.

---

## [v0.7.2] — 2026-05-22

Wave 3 (part 2, final) of the status-desync epic (#218) — completes the epic. The high-risk store-consolidation refactor held back from v0.7.1, verified live before ship. Full detail: [`.tiki/releases/v0.7.2-changelog.md`](.tiki/releases/v0.7.2-changelog.md).

### Changed
- **Single `activeWork` store** (#223). Collapsed the two hand-synced `activeWork` copies (React-local `App.state` vs `tikiStateStore`) — which let the sidebar and kanban diverge — onto `tikiStateStore` as the single source for sidebar, kanban, detail, and stale detection. The store seeds `activeWork` to a stable `{}` ref, removing the inline `?? {}` fallback that is the #210/#212 render-loop crash class (dead `EMPTY_ACTIVE_WORK` removed). Shipped after a live `tauri:dev` gate, since the failure mode is a runtime render loop unit tests don't catch.

---

## [v0.7.1] — 2026-05-21

Wave 3 (part 1) of the status-desync epic (#218) — write-integrity hardening, no UI changes. Full detail: [`.tiki/releases/v0.7.1-changelog.md`](.tiki/releases/v0.7.1-changelog.md).

### Fixed
- **Write integrity — `state.mjs` lock + watcher repoint** (#224). `state.mjs` now serializes its read-modify-write behind an exclusive lockfile (stale-steal + exit-cleanup, Node built-ins) so chained writes during a release cascade can't lose an update. The desktop watcher's startup anchoring is fixed (it watched a doubled `cwd/.tiki/.tiki` path) and a superseded watcher self-terminates, so after startup-restore it observes the active project's `.tiki`.

---

## [v0.7.0] — 2026-05-21

Wave 2 of the status-desync epic (#218). v0.6.7 fixed where release issues *landed*; v0.7.0 attacks the master cause — ~4 surfaces deriving status independently from ~5 sources — with a single source of truth plus a GitHub freshness mechanism. Full per-issue summary: [`.tiki/releases/v0.7.0-changelog.md`](.tiki/releases/v0.7.0-changelog.md).

### Added
- **Single source of truth — `deriveDisplayStatus()` selector** (#222). One pure selector implements the canonical first-match precedence table from #218 (`{ column, label, pipelineState, badge, anomaly? }`); the Kanban board, detail GitHub badge, and pipeline timeline all consume it, so they agree by construction. GitHub/Tiki disagreement is surfaced as an explicit anomaly. A fresh-ref guard test protects the #210/#212 crash class.
- **GitHub freshness — re-sync on window focus** (#221). Re-syncs issues/PRs/releases on window focus / tab visibility (default on), with an opt-in periodic poll (off by default, 60s floor, rate-limit-gated via #110). Settings in the GitHub section.

### Fixed
- **Frozen display across surfaces** (#220). Detail panel re-fetches the selected issue on state change (no reselection needed); the Rust watcher switched to trailing-edge debounce so the final write of a burst is always emitted; stale `work.phase` "1/N" is cleared on completion in both `state.mjs` and the Rust IPC (parity-tested).

---

## [v0.6.7] — 2026-05-21

Single-issue patch — fixes a release-pipeline data-loss bug (Wave 1 / MVP of epic #218). Full per-issue summary: [`.tiki/releases/v0.6.7-changelog.md`](.tiki/releases/v0.6.7-changelog.md).

### Fixed
- **Release-shipped issues now reach the Kanban Completed column** (#219). `/tiki:release` children were removed from `activeWork` but never added to `history.recentIssues`; the Completed column read only `recentIssues`, so release issues vanished from the board. The column now unions `recentIssues` + `recentReleases[].issues` (deduped) and the cross-column exclusion set is uncapped — retroactively surfacing past releases (incl. v0.6.6's #214/#215/#216) with no `state.json` migration. `release.md` teardown now appends per-child issue history (coverage-test guarded); `state.mjs append-history` is idempotent.

---

## [v0.6.6] — 2026-05-21

First feature release surfaced from the 2026-05-20 codebase deep-dive — three additions that activate dormant data-model capacity and stand up the long-specified extensibility layer. Full per-issue summary: [`.tiki/releases/v0.6.6-changelog.md`](.tiki/releases/v0.6.6-changelog.md).

### Added
- **Live planning checklist** (#216). PLAN's success criteria become a live checklist: EXECUTE marks each criterion verified once **all** of its covering phases (per `coverageMatrix`) complete, and the detail panel renders a ticking ☑/☐ list with `N/M` progress for both in-flight and completed issues. Activates the dormant `SuccessCriterion.verified`/`verifiedAt` fields — no schema change.
- **`config.json` schema, validation, and in-app editor** (#214). A canonical JSON schema (`additionalProperties:false`) for `.tiki/config.json`, a validator that flags misspelled keys as warnings instead of silently defaulting, atomic `read_tiki_config`/`save_tiki_config` Tauri commands, and a Settings → Workflow editor with inline validation (E33).
- **Lifecycle hooks** (#215). The long-specified `.tiki/hooks/` system, implemented as a real `run-hook.mjs` runner invoked from EXECUTE and SHIP. Six hook points with documented `TIKI_*` env vars; `.ps1`/`.sh` support; `pre-*` hooks block on failure, `post-*` warn. Sample registry ships disabled. See [`docs/HOOKS.md`](docs/HOOKS.md).

### Internal
- `@tiki/shared` +21 tests, desktop +25 vitest / +6 Rust, framework `node:test` 10 → 21. Test totals at ship: shared 86, desktop 144, framework 21, Rust 34. `pnpm build` + `cargo clippy --deny warnings` clean.

---

## [v0.6.5] — 2026-05-20

Blank-screen crash fixes and crash containment. Full detail: [`.tiki/releases/v0.6.5-changelog.md`](.tiki/releases/v0.6.5-changelog.md).

### Fixed
- **Blank screen from unstable Zustand selector fallbacks** (#210). Nine selectors used inline `?? []` / `?? {}`.
- **Blank screen v2: unstable hook arguments** (#212). The same bug class passed as hook arguments in `App.tsx`.

### Added
- **Nested `ErrorBoundary`** (#212) so a render crash is contained instead of blanking the app.

---

## [v0.6.4] — 2026-05-15

Bulk YOLO ships, closing the last deferral from v0.6.2 #96. Full detail: [`.tiki/releases/v0.6.4-changelog.md`](.tiki/releases/v0.6.4-changelog.md).

### Added
- **Bulk YOLO cascade** (#206). A persisted per-project queue store, an auto-advance controller on the `tiki-file-changed` listener that dispatches `/tiki:yolo` per issue to one shared terminal, and a non-modal `BulkYoloDialog` with Pause/Resume/Abort.

### Notes
- Pauses on hard failure for manual resume, like `/tiki:release`. Desktop tests 114 to 122.

---

## [v0.6.3] — 2026-05-15

Completes three of four batch-operations items deferred from v0.6.2. Full detail: [`.tiki/releases/v0.6.3-changelog.md`](.tiki/releases/v0.6.3-changelog.md).

### Added
- **Batch operations follow-up** (#203). Shift+click range selection, bulk remove-label (union of labels on the selection), and bulk assign-to-release via a pre-populated `ReleaseDialog`.

### Notes
- Desktop tests 105 to 114; bulk YOLO re-deferred to #206.

---

## [v0.6.2] — 2026-05-15

Rate-limit visibility, hands-off releases, and the first batch-operations and kanban reorder features. Full detail: [`.tiki/releases/v0.6.2-changelog.md`](.tiki/releases/v0.6.2-changelog.md).

### Added
- **GitHub API rate-limit indicator** (#110). Footer shows `remaining/limit` with severity colors.
- **`/tiki:release` runs hands-off with parallel-wave dispatch** (#195). No `AskUserQuestion` prompts on the success path.
- **Auto-refresh sidebars after pipeline events** (#196).
- **Phase summary view in IssueDetail** (#93).
- **Kanban drag-to-reorder within columns, plus reset** (#97).
- **Batch operations** (#96). Multi-select on kanban cards and sidebar issues with a close/label toolbar.

---

## [v0.6.1] — 2026-05-15

UX polish continued: six interface improvements from a UI deep-dive, plus the Claude CLI resolver fix. Full detail: [`.tiki/releases/v0.6.1-changelog.md`](.tiki/releases/v0.6.1-changelog.md).

### Added
- **Status-aware Resume button on Active Work cards** (#186).
- **Shared `<Skeleton>` primitive** (#183) with three adoption sites.
- **Toast action buttons** (#185).
- **Inline validation across `IssueFormModal` fields** (#184).
- **Step-specific icons in Pipeline Timeline** (#181).
- **Illustrated empty state for kanban columns** (#182).

### Fixed
- **Enhance-with-AI mislabeled "CLI not installed"** (#180). GUI processes inherit a login-time PATH; the resolver now finds Claude Code.

---

## [v0.6.0] — 2026-05-14

"UX polish" — the first backlog-driven release since v0.5.0, breaking the v0.5.4–v0.5.7 single-issue reactive-bugfix streak. Five enhancements from `docs/ENHANCEMENT-IDEAS.md` (E2, E3, E10, E11, E14) scoped and shipped together. Full per-issue summary: [`.tiki/releases/v0.6.0-changelog.md`](.tiki/releases/v0.6.0-changelog.md).

### Added
- **Regex toggle in terminal search** (#173). A `.*` toggle beside the `Aa` case toggle, forwarding `regex` to `@xterm/addon-search`; uncompilable patterns are caught with an "Invalid regex" indicator (E2).
- **Runtime terminal font-size** (#174). `Ctrl+=` / `Ctrl++` / `Ctrl+-` / `Ctrl+0` resize the live terminal and reflow the grid; `Ctrl+Shift+-` still reaches readline undo (E3).
- **Jump-to-terminal from the detail panel** (#175). Issue-scoped commands record their terminal; the issue detail panel offers a "Jump to terminal" button that switches view, tab, and focus. Hidden when no live association exists (E10).
- **Illustrated detail-panel empty state** (#176). The bare "Select an issue" fallback becomes a GET → SHIP pipeline diagram plus a `Ctrl+K` hint (E11).
- **Recovery dialog parse-failure line** (#177). A structured "line N, column M" callout in the error summary; backup previews are line-numbered with the offending row highlighted and scrolled into view (E14).

### Internal
- New unit tests (`TerminalSearch.test.ts`, `terminalStore.test.ts`, `parseJsonErrorLocation` cases) — desktop vitest suite grew from 76 to 89 cases.

---

## [v0.5.7] — 2026-05-14

Single-issue follow-up to v0.5.6 restoring terminal copy/paste, non-functional since the v0.5.3 terminal-polish bundle. Full per-issue summary: [`.tiki/releases/v0.5.7-changelog.md`](.tiki/releases/v0.5.7-changelog.md).

### Fixed
- **Ctrl+V paste and Ctrl+C copy restored in the terminal** (#171). #155 deleted the custom paste handler, betting xterm.js's native `paste`-event listener would own paste — but it doesn't fire reliably in the Tauri WebView2, so paste was dead in v0.5.6 with no fallback. Restores an explicit `Ctrl+V`/`Ctrl+Shift+V` handler (reads the clipboard, calls `xterm.paste()` — bracketed-paste preserved). Adds `Ctrl+C` with the Windows Terminal / VS Code convention: copy on selection, SIGINT otherwise (plain `Ctrl+C` previously always sent SIGINT). A capture-phase `paste` suppressor on the parent container structurally prevents the #155 double-paste regression. No new dependencies.

### Known limitations
- The `tauri-plugin-clipboard-manager` robustness upgrade was deferred — it needs an elevated `pnpm install` (the #161 reparse-point blocker). This release uses the no-dependency `navigator.clipboard` path, smoke-tested before tagging.

---

## [v0.5.6] — 2026-05-14

Single-issue follow-up to v0.5.5 fixing the clickable-URL regression introduced by the xterm namespace migration. Full per-issue summary: [`.tiki/releases/v0.5.6-changelog.md`](.tiki/releases/v0.5.6-changelog.md).

### Fixed
- **Clickable URLs in terminal restored** (#169). Adds `allowProposedApi: true` to the `XTerm` constructor. `@xterm/addon-web-links@0.12.0` relies on an API that 5.4+ gates behind this flag — without it, `loadAddon` succeeded silently but URL click handlers were never attached. Confirms v0.5.5's "no behavior change" claim was incorrect.

### Known limitations
- Ctrl+V and Ctrl+Shift+C clipboard shortcuts remain unverified. Status (regression vs pre-existing) is still pending an A/B test against v0.5.4. Intentionally not changed in v0.5.6 to avoid re-introducing the #155 double-paste regression.

---

## [v0.5.5] — 2026-05-13

Single-issue release carrying the xterm namespace migration deferred from v0.5.4. Full per-issue summary: [`.tiki/releases/v0.5.5-changelog.md`](.tiki/releases/v0.5.5-changelog.md).

### Changed
- **xterm.js package namespace**: `xterm@5.3.0` → `@xterm/xterm@5.5.0` (#161). 5.3.0 was the last release on the unscoped name. No behavior change; addons were already on the scoped namespace, so TS jump-to-definition now lands on the right surface.

### Known issues
- Terminal clickable URLs and Ctrl+V/Ctrl+C clipboard shortcuts observed not working during v0.5.5 smoke test (#169). Investigation pending — may be pre-existing or a regression from the namespace swap; A/B against v0.5.4 will isolate.

---

## [v0.5.4] — 2026-05-13

Five-issue follow-up to v0.5.3's paste fix. Most were originally queued for v0.5.3 but split out after build verification was blocked locally. Full per-issue summaries: [`.tiki/releases/v0.5.4-changelog.md`](.tiki/releases/v0.5.4-changelog.md).

### Added
- **Clear Scrollback** terminal tab context-menu entry + **Ctrl+Shift+K** shortcut (#158). Fulfills ENHANCEMENT-IDEAS E1.
- **Resume Conversation banner** for terminals that previously ran `claude` (#159). Auto-types `claude --continue` on click. Optional 5-second auto-resume via new **Auto-resume Claude conversations** setting. Privacy: only commands matching `^claude` are persisted.

### Fixed
- **Ctrl+W and Ctrl+T no longer eat shell keys** (#156). Ctrl+W is now gated by an `.xterm`-focus check; Ctrl+T is unbound (readline's `transpose-chars` reaches the shell). **Ctrl+Shift+T** opens new tabs.
- **PTY UTF-8 carryover + 10ms IPC coalescing** (#157). Multi-byte sequences across 4KB read boundaries no longer become U+FFFD; PowerShell tab-completion no longer floods the renderer. Supersedes ENHANCEMENT-IDEAS E4.

### Docs
- **Settings explainer**: Ctrl+Z in the terminal is SIGTSTP, not undo (#160).

### Deferred
- `@xterm/xterm` package migration (#161) moved to v0.5.5 — the package.json swap requires a `pnpm-lock.yaml` regeneration that can't be done locally right now (Windows Defender blocks pnpm install workspace junctions on this machine).

---

## [v0.5.3] — 2026-05-13

Narrow patch: terminal paste fix, a CI hotfix, and a cure for version drift. Full detail: [`.tiki/releases/v0.5.3-changelog.md`](.tiki/releases/v0.5.3-changelog.md).

### Fixed
- **Ctrl+V no longer double-pastes** (#155).
- **`cargo clippy --deny warnings` failure on Linux CI** from an unused `mut` in `hidden_command`.

### Notes
- Every version file had been pinned at 0.5.0 since v0.5.0; this release re-synced them.
- The PR workflow (#145) ran for the first time here; PRs #146-#154 had merged without CI.

---

## [v0.5.2] — 2026-05-13

Dependency graph richness (Bundle A): the graph telegraphs work state at a glance. Full detail: [`.tiki/releases/v0.5.2-changelog.md`](.tiki/releases/v0.5.2-changelog.md).

### Added
- **Node height scales with plan phase count** (#152).
- **Edges animate while work flows through them** (#151).
- **GitHub label chips below each issue title** (#153).
- **Hard dependencies solid, soft references dashed** (#154).

---

## [v0.5.1] — 2026-05-13

Dependency graph fixes plus the first v2 visuals; first release to ship `/tiki:release` create-if-absent end to end. Full detail: [`.tiki/releases/v0.5.1-changelog.md`](.tiki/releases/v0.5.1-changelog.md).

### Fixed
- **Release JSON visibility gap** (#147). `/tiki:release` auto-creates `.tiki/releases/{version}.json`; `load_tiki_releases` gained `include_archived`.
- **Dependency graph version dropdown sorts semver-correctly** (#148).
- **Parser finds markdown "Related:" sections** (#150).

### Added
- **Dependency Graph v2** (#149). Swimlanes, in-node progress fills, and hover-to-trace lineage.

---

## [v0.5.0] — 2026-05-12

### Added
- **`state.mjs get <work-id> [--field <path>]`** — bash-friendly read path; dot-path field extraction; scalars print raw, objects as JSON (E27).
- **`state.mjs remove <work-id>`** — atomic removal of an `activeWork` entry. Closes the standalone-ship direct-JSON exception (E25).
- **`state.mjs append-history <issue|release>`** — typed appender for `history.recentIssues` / `history.recentReleases`; shapes match `state.schema.json` (E26).
- **`state.mjs --dry-run`** — preview a `transition` / `remove` / `append-history` without writing; illegal transitions still exit 1 (E28).
- **AUDIT-time algorithmic checks** — `audit.md` enforces bidirectional `successCriteria` ↔ `coverageMatrix` matching and runs Kahn's algorithm on phase dependencies to catch cycles at plan-time (E31, E32).
- **Three-way transition-table parity test** at `packages/shared/src/__tests__/transitions-parity.test.ts` — parses both mirrors (`state.mjs` LEGAL, `state_transition.rs` match arms) and asserts pair-for-pair equality with the canonical `VALID_TRANSITIONS`. Replaces the "must be kept in sync" comments with mechanical enforcement (E44).

### Changed
- **`scripts/version-bump.mjs`** now also bumps root `package.json` (was stuck at `0.1.0`) (E45).
- **`ship.md` and `release.md`** state-management sections rewritten to call the new shim subcommands instead of describing direct JSON writes.
- **`package.json` root `test:ts`** now runs `packages/shared` tests in addition to `apps/desktop` (the existing `transitions.test.ts` was silently unrun in CI before this).
- **`.github/workflows/pr.yml`** adds a `Vitest (packages/shared)` step so shared-package tests run on every PR.

---

## [v0.4.2] — 2026-05-12

### Added
- **Semantic `WorkStatus` color tokens** in `index.css` for both dark and light themes (E49).
- **Pulse animation on the currently-executing phase segment** anchored to `--status-executing` (E50).
- **Selected-card elevation** — accent ring + soft drop-shadow on selected `IssueCard` / `KanbanCard` (E53).
- **Accent ring on card hover** — `WorkProgressCard.clickable` and `IssueCard` get a 1px accent box-shadow on hover (E54).
- **Pulse on busy terminal-tab `StatusDot`** when `status === 'busy'` (E56).

### Accessibility
- **Respect `prefers-reduced-motion`** — global CSS rule + `<MotionConfig reducedMotion="user">` wrapper so every framer-motion consumer honors the OS preference (E52).

---

## [v0.4.1] — 2026-05-12

### Added
- **CHANGELOG.md** at repo root (E40).
- **Click an Active Work card** in the sidebar to open it in the detail panel (E5).
- **Failed-aware kanban columns** — column headers visually highlight when any contained card has `failed` status (E9).
- **Command palette inherits selected-issue context** — `tiki:get`, `tiki:execute`, `tiki:ship`, `tiki:yolo` offer contextual `Run on #N (current issue)` variants when an issue is selected (E13).
- Enhancement backlog `docs/ENHANCEMENT-IDEAS.md` (48 items, IDs E1–E48).

### Changed
- **CLAUDE.md** documents the `packages/framework/scripts/state.mjs` shim (the bash-callable mirror of the Rust `state_transition` IPC), and warns about the Windows pnpm reparse-point env trap (E37).
- **`release.yml`** generates a real release body from `.tiki/releases/v*-changelog.md` instead of the static "See the assets below…" stub (E41).

### Fixed
- **`fs_utils::atomic_write`** now `fsync`s the tmp file before rename — closes a power-loss durability window for `state.json` (E18).

---

## [v0.4.0] — 2026-05-11

### Added
- Canonical `WorkStatus` transition table in `@tiki/shared` with `canTransition` / `assertTransition` helpers (#103).
- Terminal search overlay (Ctrl+F) via `@xterm/addon-search`, scoped per terminal leaf (#87).
- vitest infrastructure for `@tiki/shared` (47 test cases for the transition table).

### Changed
- Rust `is_legal_transition` and JS shim `LEGAL` constant now mirror the canonical `@tiki/shared` table.
- `review.md` (both copies) routes the `pending → reviewing` transition through the validated shim — last known direct-JSON enforcement gap closed.

### Removed
- `failed → shipping` removed from the legal transition table (the issue body's explicit bad example).

### Note
- Issue #114 (project templates for `.tiki/` initialization) was originally scoped to v0.4.0 but deferred after a local Windows env issue blocked verification mid-session.

---

## [v0.3.0] — 2026-05-11

### Added
- Typed Rust `state_transition` IPC (apps/desktop/src-tauri/src/state_transition.rs) (#144).
- bash-callable `state.mjs` CLI shim mirroring the Rust transition contract (#144).
- vitest + Rust integration tests with fixtures (#145).
- `.github/workflows/pr.yml` CI gate on PRs to main (#145).
- StateRecoveryDialog with one-click backup restore on unparseable `state.json` (#146).
- `.broken.json` safety snapshots that persist across retention pruning (#146).
- New IPC commands: `state_transition`, `restore_backup_safe`, `read_backup_content`, `write_fresh_state`.

### Changed
- Framework command prose contracts shrunk by ~60%: state mutations now call the shim instead of inlining JSON shapes.

---

## [v0.2.19] — 2026-05-09

### Fixed
- Archived/shipped releases display inconsistently in sidebar and detail (#143).

---

## [v0.2.18] — 2026-05-09

### Added
- In-app framework update — detect outdated `.claude/commands/tiki/` and reinstall with one click (#141).

### Changed
- Default panel sizes adjusted to 15/65/20 (sidebar/main/detail) (#139).

### Fixed
- In-app update install path: dialog plugin capability permission was missing (#140).
- Shipped releases still appearing in sidebar (#142).

---

## [v0.2.17] — 2026-05-09

### Added
- Parallel phase execution (#99).
- Automated test framework integration (#100).
- Auto-healing for failed phases (#101).
- `tiki:research` command and `.tiki/research/` knowledge-capture convention (#102).

---

## Earlier releases

For v0.2.16 and earlier, see the per-release files under `.tiki/releases/archive/` and the [GitHub Releases page](https://github.com/Eric-Ness/Tiki-V2/releases).
