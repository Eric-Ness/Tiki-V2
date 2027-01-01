# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Tiki v2 is a GitHub-issue-centric workflow framework for Claude Code. It orchestrates software development against GitHub issues with a structured pipeline: GET → REVIEW → PLAN → AUDIT → EXECUTE → SHIP.

## Repository Structure

This is a **pnpm monorepo** with three main packages:

- `packages/shared` - TypeScript types and JSON schemas (`@tiki/shared`)
- `packages/framework` - Claude Code commands (14 `/tiki:*` commands) + Node scripts they call (`scripts/*.mjs`) + plugin manifest/hooks
- `apps/desktop` - Tauri desktop app (React frontend + Rust backend)

## Development Commands

```bash
# From root - workspace operations
pnpm install              # Install all dependencies
pnpm build                # Build all packages (uses tsc -b: stricter than typecheck)
pnpm typecheck            # Type-check all packages (uses tsc --noEmit)
pnpm test                 # Run all tests (vitest + cargo test)
pnpm test:coverage        # All tests, failing below 100% coverage (CI runs these; Rust at 99%)
pnpm test:coverage:rust   # Only the Rust part (once: rustup component add llvm-tools)
pnpm clean                # Clean all build outputs

# From apps/desktop - Tauri development
pnpm tauri:dev            # Run desktop app in dev mode
pnpm tauri:build          # Build desktop binary
pnpm lint                 # ESLint
pnpm test:coverage        # Vitest, failing below 100% coverage (report in coverage/)

# Windows requirement: Run Tauri dev from "x64 Native Tools Command Prompt for VS 2022"
```

### Important: `pnpm build` ≠ `pnpm typecheck`

`pnpm build` runs `tsc -b` (project references), which is **stricter** than the `--noEmit` mode used by `pnpm typecheck`. In particular, discriminated-union narrowing through intermediate booleans fails under `tsc -b` but slips past `tsc --noEmit`. **Always verify with `pnpm build` before assuming a change is type-clean.**

## Architecture

### Tiki State System

All state lives in `.tiki/` directory:
- `.tiki/state.json` - Central state file: `activeWork` (keyed by ID: `issue:42`, `release:v1.2`) + `history`. **Not tracked in git** since #307 (`.gitignore`; same for `journal.ndjson`): tracked, checkouts/merges rolled it back. The desktop doctor warns if it is tracked again.
- `.tiki/journal.ndjson` - Intent log: one line per `state.mjs step` call, plus `invoked` lines from the `UserPromptSubmit` hook; read by the reconciler and the drop detector
- `.tiki/insights/findings.ndjson` - `dropped-step` / `step-rejected` findings (#306); shown by `/tiki:version` via `state.mjs findings`
- `.tiki/plans/issue-N.json` - Phase definitions, success criteria with checks and evidence, `lockedFiles`; created by `plan.mjs write`, archived to `plans/archive/` by `state.mjs ship-finalize` / `plan.mjs archive` (#308)
- `.tiki/releases/v1.1.json` - Release groupings; created/archived by `state.mjs release create|archive` (or archived by the reconciler once every child is completed and the tag exists, #312); shipped defs live in `releases/archive/` ("location is truth")
- `.tiki/config.json` - Test, auto-heal, verification (`workflow.verification.tdd`) and parallel-execution settings
- `.tiki/research/*.md` - Domain knowledge
- `.tiki/hooks/hooks.json` + scripts - Lifecycle hooks (see below)
- (`.tiki/commands/` is a reserved path constant in `@tiki/shared`; custom commands have no runtime support yet)

Full architecture, writers table, transition table and reconciler rules: [docs/DESIGN.md](docs/DESIGN.md).

### Desktop App Architecture

**Frontend (React + TypeScript):**
- Components organized by feature: `layout/`, `sidebar/`, `terminal/`, `detail/`, `kanban/`, `dependencies/`, `releases/`, `settings/`, `recovery/`, `work/`
- Display status is derived in `src/utils/deriveDisplayStatus.ts` and fed to every surface (Active Work sidebar, issue list, kanban, detail, dependency graph) by `src/utils/workDisplay.ts` (#310); components never read `work.status` themselves (guard test `displayStatusGuard.test.ts`)
- State management via Zustand stores in `src/stores/`
- Terminal emulation with xterm.js

**Backend (Rust + Tauri):**
- `src-tauri/src/commands.rs` - IPC commands exposed to frontend; `resolve_tiki_path` errors on a missing `.tiki` path (no cwd fallback, #313), the frontend builds paths only with `utils/tikiPath.ts`
- `src-tauri/src/watcher.rs` - File system watcher for `.tiki/` changes
- `src-tauri/src/state.rs` - serde types for `.tiki/` files (lenient legacy shims)
- `src-tauri/src/fs_utils.rs` - resilient JSON reads, atomic writes
- `src-tauri/src/github/` - all GitHub access via `gh`; `src-tauri/src/terminal/` - PTY

**Rust tests**: `src/app.rs` holds the Tauri builder and the few commands that need an `AppHandle`; it is the one file coverage leaves out, so keep logic out of it. Code that emits events takes an `emit` closure instead. `test_support.rs` has `TempDir`; `github/fake_cli.rs` stands in for `gh`, `git` and `claude`. Tests never use the real `gh` login, Claude key or network.

**Component tests** (`src/components/__tests__/*.dom.test.tsx`) use jsdom + Testing Library and opt in with `// @vitest-environment jsdom` on line 1; other tests run in plain node. `dom.tsx` there holds the fake backend (`backend({command: answer})`, `calls(command)`) and cleans up after each test.

### Framework Commands

Hybrid Markdown + XML format (see `packages/framework/commands/`). Installed copies in `.claude/commands/tiki/` must stay byte-identical (guard test `commands-sync`).
- `get.md` - Fetch GitHub issue (`/tiki:get`)
- `review.md` - Analyze issue, draft success criteria (`/tiki:review`)
- `plan.md` - Break into phases (`/tiki:plan`)
- `audit.md` - Validate plan (`/tiki:audit`)
- `execute.md` - Run phases with sub-agents (`/tiki:execute`)
- `ship.md` - Commit, push, close, tear down state (`/tiki:ship`)
- `yolo.md` - Full automated pipeline (`/tiki:yolo`)
- `release.md` - Run every issue in a release in dependency waves, then bump/PR/tag (`/tiki:release`)
- `research.md` - Capture domain knowledge into `.tiki/research/` (`/tiki:research`)
- `scaffold.md` - Greenfield interview → brief + epic/issue spine (`/tiki:scaffold`)
- `claudemd.md` - Generate a project CLAUDE.md from a scaffold brief (`/tiki:claudemd`)
- `init.md` - Set up Tiki in the current project without the desktop (`/tiki:init`, runs `init-project.mjs`)
- `update.md` - Update the plugin and/or the project's copy install to the latest release (`/tiki:update [--check]`, runs `update-framework.mjs`)
- `version.md` - Show installed versions, check for updates (`/tiki:version`)

### Framework Scripts (`packages/framework/scripts/`, Node built-ins only)

- `state.mjs` - state.json shim: `step` (the one call commands use per step boundary: journal + transition + plan fields, prints `TIKI-STATE:`), `ship-finalize` (the whole SHIP teardown in one call, run before the ship commit, #307), `release create|archive` (#312), `transition`, `get`, `remove`, `append-history`, `journal`, `parallel`, `heal-attempt`, `enrich`, `release-wave`, `findings`
- `plan.mjs` - plan files: `write` (create, schema-validated), `archive`, field updates `phase`, `verify-criteria [--run]`, `audited`; success-criteria checks `audit-check`, `red-check`, `verify-manual`, `unlock`, `abandon`, `ship-check` (#314); resolves the main repo `.tiki` from a worktree
- `reconcile-state.mjs` - derives state from artifacts; runs automatically on `Stop`/`SubagentStop` hooks (`--print` for a dry snapshot); on `Stop` it first runs dropped-step detection (`--detect-drops` → `detect-drops.mjs`)
- `prompt-hook.mjs` - `UserPromptSubmit` hook: journals every `/tiki:<cmd> <N>` invocation (silent, always exit 0)
- `lock-hook.mjs` - `PreToolUse` hook (`Edit|Write|MultiEdit|NotebookEdit`): blocks edits to a plan's `lockedFiles` while the issue is executing at EXECUTE (exit 2; fails open)
- `detect-drops.mjs` - writes a `dropped-step` finding for each invocation that ended its turn without its `step` call
- `run-hook.mjs` - lifecycle hook runner
- `invariants.mjs` - read-only framework invariants over a `.tiki/` snapshot (the eval suite's answer key); run by `/tiki:version` and the release-readiness gate, `--record` appends findings
- `update-framework.mjs` - `/tiki:update`: finds the install channels (`claude plugin list --json`, `.claude/commands/tiki/`), compares with the latest GitHub release, runs `claude plugin marketplace update` + `plugin update`, then the updated plugin's `bootstrap-scripts.mjs` (plugin channel) or `install.js` (copy channel) in the project; every external command goes through an injected runner (tests fake `claude`/`gh`/`git`)
- `init-project.mjs` - `/tiki:init`: seeds `.tiki/state.json` + `config.json` if absent, appends `TIKI_GITIGNORE_LINES` to `.gitignore` (mirrored by the desktop's `STARTER_GITIGNORE`, parity test), reports git/remote; registers no hooks
- `bootstrap-scripts.mjs` - plugin `SessionStart` hook that copies scripts to `.claude/tiki/scripts/` at the project root (nearest `.git`, then `.tiki`), never in the subfolder a session is in
- `legacy-files.mjs` - Tiki v1 leftovers: `LEGACY_COMMAND_NAMES` (install.js and the desktop installer delete these from `.claude/commands/tiki/`), and a read-only check `/tiki:version` runs
- `mark-audited.mjs` - legacy (folded into `plan.mjs audited`)
- `migrate-stale-artifacts.mjs` - one-time #300 cleanup

### Type System

Core types in `@tiki/shared`:
- `WorkStatus`: `'pending' | 'reviewing' | 'planning' | 'executing' | 'paused' | 'shipping' | 'completed' | 'failed'`
- `PhaseStatus`: `'pending' | 'executing' | 'completed' | 'failed' | 'skipped'`
- `Work`: `IssueWork | ReleaseWork` - discriminated union for work items

## Key Design Decisions

1. **GitHub as Source of Truth** - Issues/milestones in GitHub, Tiki orchestrates work
2. **Fresh Context Execution** - Large work broken into phases, each executed by sub-agents
3. **Work-Scoped State Keys** - State keyed by work ID (`issue:N`), not terminal ID
4. **Multi-Context Support** - Multiple terminals can work on different issues simultaneously

## State Mutation: Always Through `state.mjs`

The framework has **two** mirrored implementations of the state-transition contract:

- `packages/framework/scripts/state.mjs` — bash-callable Node CLI used by framework commands (the real writer)
- `apps/desktop/src-tauri/src/state_transition.rs` — typed Rust IPC. **No frontend code calls it today**; it is kept in parity by tests only. The desktop's actual writer is `update_work_status` in `commands.rs` (Pause/Reset/Remove). Since #311 it takes the same `state.json.lock` as `state.mjs`, checks Pause/Reset against the transition table (`is_legal_transition`), keeps unknown fields (`#[serde(flatten)] extra` on the state structs), and Remove writes a `history.removed` tombstone that the reconciler's bootstrap honours.

Framework commands (`.claude/commands/tiki/*.md`) must mutate pipeline state via **one `step` call per step boundary** (#306), never raw JSON writes and never `transition`/`journal` directly (guard test):

```bash
node .claude/tiki/scripts/state.mjs step issue:42 EXECUTE \
  --phase-current 2 --phase-total 5 --phase-status executing
node .claude/tiki/scripts/state.mjs step issue:42 SHIP --outcome pause --reason "pre-ship tests failed"
```

`step` journals and transitions under one lock (AUDIT `--outcome ok` also marks the plan audited), prints a `TIKI-STATE:` line, and on an illegal move exits 1 with a STOP instruction plus a `step-rejected` finding. Outcomes: start (default) → the step's status, ok → same except SHIP → `completed`, fail → `failed`, pause → `paused`.

The canonical transition table lives at `packages/shared/src/types/transitions.ts` and both implementations mirror it (with `STEP_STATUSES`, the step/status table, and `REOPEN_FROM`: leaving `completed` needs `--reopen`). #305 added `shipping → paused`, `failed → shipping|completed`, `executing|planning → planning|reviewing`, `executing → pending` (desktop Reset; `shipping → pending` stays refused) and the explicit reopen. The shim validates transitions and the step/status pair (rejects illegal pairs with exit 1), preserves `parentRelease`, and atomically writes via temp-file + rename. The old direct-JSON exceptions were replaced by `remove`, `append-history` and `parallel` (#275). Plans and release defs are script-owned since #307/#308/#312 (guard test `artifact-ownership.test.mjs`); the only remaining raw writes by the model are release changelogs, research docs and scaffold drafts.

**The shim only protects calls that happen.** Every step call is still a bash line in command prose that Claude may skip. Since #305/#306: every shim block is followed by a stop rule, every `<error>` branch has a literal `step … --outcome fail|pause` line (or `state="none"`), and a skipped call is no longer silent: the `UserPromptSubmit` hook journals each `/tiki:*` invocation and the `Stop` hook writes a `dropped-step` finding before the reconciler heals forward progress. Read [docs/REVIEW-2026-12.md](docs/REVIEW-2026-12.md) before changing state handling.

## Known Environment Gotchas

### Windows pnpm reparse-point block

On Windows 11 (24H2 and newer; possibly older builds), pnpm's isolated linker creates NTFS junctions under `node_modules/` that the OS rejects as "untrusted mount points," causing `pnpm install` to fail mid-link. Symptoms include `UNKNOWN: unknown error, open '...node_modules\.pnpm\<pkg>\node_modules\<sub>\package.json'` or, with a clearer error path, `The path cannot be traversed because it contains an untrusted mount point.`

**Root cause:** This is a kernel-level mitigation, **not** Defender. Every NTFS reparse point gets labeled with the Mandatory Integrity Level of the process that created it, and the kernel refuses to follow Medium-IL-created junctions for any reader. Defender exclusions don't fix the underlying behavior — they only reduce scan overhead during installs.

**Fix:** Run `pnpm install` from an **elevated PowerShell**. High-IL-created junctions are trusted by the kernel for all readers, so the rest of the toolchain (IDE, vite dev server, tauri build, vitest, cargo) keeps running from a normal (Medium-IL) shell afterward. Only the install step needs admin.

```powershell
# Elevated PowerShell — when installing/updating deps:
cd <repo>
pnpm install

# Normal PowerShell — everything else:
pnpm build
pnpm tauri:dev
```

**Sticky-state gotcha:** If a previous Medium-IL `pnpm install` left partial junctions, a subsequent admin install's *verify* pass will report "Already up to date" without recreating them — and they remain untrusted to Medium-IL readers. To force re-creation: `cmd /c rmdir /s /q <node_modules>` at the repo root **and** each workspace dir (`apps/*/node_modules`, `packages/*/node_modules`), then re-run elevated install.

**Do NOT use `pnpm install --ignore-workspace` as a workaround** — it corrupts the node_modules layout (lower-version transitive packages hoist to root and shadow workspace-declared versions). The `NPM_CONFIG_NODE_LINKER=hoisted` workaround **also no longer suffices** as of 24H2 — workspace junctions to `@tiki/shared` still trip the same kernel check.

WSL is an alternative durable fix (bypasses the Windows reparse-point check entirely) if you don't want every install to require elevation.

## Verification: evidence, not reports (#314)

A success criterion is `kind: "auto"` with `check: {command, expect}`, or `kind: "manual"` (no `kind` = legacy, treated as manual). `verified: true` is written only by `plan.mjs` from stored evidence: `verify-criteria --run` runs the checks (exit 0 AND `expect` matched), `verify-manual --by` records a human confirmation. Phase completion verifies nothing. TDD is a mechanism: phase 1 is the `testFirst` phase, `plan.mjs red-check` must see each check fail before implementation (`.tiki/config.json` `workflow.verification.tdd`: `required` = error, `preferred` = warning (default), `off` = skip), and the test-first files are then locked by `lock-hook.mjs`. AUDIT rejects an `auto` criterion without a check, a check that cannot fail (`echo ok`, `|| true`, a pipe into `tail`), and a `plan.requirements` entry with no criterion and no `outOfScope` reason; `ship-check` and `state.mjs ship-finalize` refuse without passing evidence newer than the red run. Only the user may `plan.mjs abandon` a criterion: it is never verified, and SHIP lists it (and out-of-scope requirements) as handoffs. Checks run plan-authored shell commands: see the security note in [docs/DESIGN.md](docs/DESIGN.md).

## Eval suite: a state bug needs an eval case

`packages/framework/evals/` (`pnpm evals`): static guard tests, every golden fixture against the invariants in `scripts/invariants.mjs`, and `scenarios/*.json` that drive a fixture through the real scripts (reconciler in-process, desktop writes mirrored). **A state or sync bug is not closed until it has a scenario**; an unfixed one is marked `"knownFailure": "#N"` and the run fails once it passes, so the marker goes with the fix. Every invariant has a mutation test proving it can fire (`evals.test.mjs`). See [packages/framework/evals/README.md](packages/framework/evals/README.md).

## Lifecycle Hooks

The `.tiki/hooks/` lifecycle hook system is **implemented** as a real runner: `packages/framework/scripts/run-hook.mjs` (Node built-ins only, mirrors `state.mjs` conventions). EXECUTE fires `pre-execute` / `phase-start` / `phase-complete` / `post-execute`; SHIP fires `pre-ship` / `post-ship`. The `execute.md` and `ship.md` command files ask Claude to invoke it at each point (so, like transitions, a hook fires only if that line is run). `pre-*` hooks BLOCK on non-zero exit (pause the pipeline); `post-*` / `phase-*` hooks WARN only. Registry lives at `.tiki/hooks/hooks.json` (all sample hooks ship **disabled**). See [docs/HOOKS.md](docs/HOOKS.md) for the full contract.

## Documentation

- [docs/DESIGN.md](docs/DESIGN.md) - Current architecture, verified against code 2026-12-15 (writers, transition table, reconciler, desktop data flow)
- [docs/REVIEW-2026-12.md](docs/REVIEW-2026-12.md) - December 2026 review: why state still drifts, full GitHub issue audit, fix plan
- [docs/ARCHITECTURE-REVIEW-2026-06.md](docs/ARCHITECTURE-REVIEW-2026-06.md) - June 2026 diagnosis ("reported, not derived") and the epics it produced
- [docs/SELF-IMPROVEMENT.md](docs/SELF-IMPROVEMENT.md) - Independent verifier + coach loops; Loop A slices 2-5 (executable criteria, red check, test lock, SHIP gate) built in #314, the rest is a proposal
- [docs/HOOKS.md](docs/HOOKS.md) - Lifecycle hook system (registry, env vars, block-vs-warn policy)
- [docs/ENHANCEMENT-IDEAS.md](docs/ENHANCEMENT-IDEAS.md) - Backlog of small/medium enhancements (E1–E68)
- [docs/archive/](docs/archive/) - Superseded Feb 2026 design/planning docs
- [CHANGELOG.md](CHANGELOG.md) - Human-readable release history
