---
name: yolo
description: Full automated pipeline - get, review, plan, audit, execute, ship
argument: <issue-number> [--parent-release <version>]
tools: Bash, Read, Write, Edit, Glob, Grep, Task, AskUserQuestion
---

# YOLO Mode

Execute the complete Tiki pipeline for an issue in one command: get → review → plan → audit → execute → ship.

YOLO mode is designed for well-defined issues where you trust the automated workflow. Each step runs with fresh context to avoid context limit issues.

<instructions>
  <step>**GET**: Fetch the issue from GitHub and initialize state</step>
  <step>**REVIEW**: Analyze requirements and derive success criteria</step>
  <step>**PLAN**: Break into executable phases</step>
  <step>**AUDIT**: Validate the plan (auto-proceed if PASS, pause if FAIL)</step>
  <step>**EXECUTE**: Run all phases sequentially</step>
  <step>**SHIP**: Commit, push, and close the issue</step>
</instructions>

<yolo-flow>
```
┌─────────┐   ┌────────┐   ┌──────┐   ┌───────┐   ┌─────────┐   ┌──────┐
│   GET   │──▶│ REVIEW │──▶│ PLAN │──▶│ AUDIT │──▶│ EXECUTE │──▶│ SHIP │
└─────────┘   └────────┘   └──────┘   └───────┘   └─────────┘   └──────┘
     │             │            │          │            │           │
     ▼             ▼            ▼          ▼            ▼           ▼
  Fetch        Analyze      Create     Validate     Run all      Commit
  issue        & derive     phases     before       phases       & close
               criteria                starting
```

**Automatic Progression Rules:**
- GET → REVIEW: Always proceed
- REVIEW → PLAN: Always proceed
- PLAN → AUDIT: Always proceed
- AUDIT → EXECUTE: Only if PASS or WARN (pause on FAIL)
- EXECUTE phases: Continue while phases pass (pause on failure)
- EXECUTE → SHIP: Only if all phases complete
</yolo-flow>

<pause-conditions>
YOLO mode will pause and ask for input when:

1. **Audit fails** - Plan has blocking issues (including an `auto` criterion without a check, #314)
2. **Red check fails** - `plan.mjs red-check` found a check that already passes before implementation under `tdd: required` (see `execute.md` `<test-first>`)
3. **Phase fails** - Verification didn't pass
4. **Tests fail** - Before shipping
5. **Ship gate refuses** - An `auto` criterion has no passing evidence newer than its red run (`plan.mjs ship-check`)
6. **Push fails** - Git issues
7. **Ambiguous requirements** - Can't derive clear success criteria

**Every pause is recorded before you stop.** Run the literal line for the step you are on (`{STEP}` is GET, REVIEW, PLAN, AUDIT, EXECUTE or SHIP); use `--outcome fail` instead when the step itself failed (a phase failed verification after auto-heal, or the push failed):

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} {STEP} --outcome pause --reason "{why}"
node .claude/tiki/scripts/state.mjs step issue:{number} {STEP} --outcome fail --reason "{what failed}"
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.

When paused, you can:
- Fix the issue and resume (the resumed step's normal step call moves `paused`/`failed` back into the pipeline)
- Skip the problematic step
- Abort the pipeline
</pause-conditions>

<sub-agent-strategy>
For context management, YOLO uses sub-agents strategically:

**Run in main context:**
- GET (quick, needs to set up state)
- AUDIT (quick validation)

**Run as sub-agent (fresh context):**
- REVIEW (may need codebase exploration)
- PLAN (benefits from fresh reasoning)
- Each EXECUTE phase (isolated work)
- SHIP (quick, needs final state)

Sub-agent calls pass summaries forward:
```
Phase 1 summary → Phase 2 context
Phase 2 summary → Phase 3 context
...
Final summary → SHIP context
```

## CRITICAL: Always emit the per-step step call from the parent

The kanban board only reflects pipeline progress if `state.mjs step` runs for each step. **Do NOT make emission conditional on how you dispatch the step** — that branch ("the skill will emit it, so I won't") is exactly how steps get dropped and the board freezes.

**The rule, with no exceptions:** BEFORE dispatching each step — whether via `Skill(...)`, a raw `Agent` / `Task`, or by doing the work inline — run the matching step call from `<state-management>` below from the parent context.

Re-emitting a step call that a skill ALSO emits is a safe no-op: same-status moves are always legal (`state.mjs` validates and idempotently rewrites). So "the parent emitted it and the skill emitted it again" is harmless; "neither emitted it" freezes the board, and the Stop hook records it as a `dropped-step` finding. When in doubt, emit.
</sub-agent-strategy>

<output>
## YOLO: Issue #{number}

### Pipeline Progress

| Step | Status | Notes |
|------|--------|-------|
| GET | {DONE/...} | {summary} |
| REVIEW | {DONE/...} | {summary} |
| PLAN | {DONE/...} | {phase count} |
| AUDIT | {DONE/...} | {PASS/WARN/FAIL} |
| EXECUTE | {DONE/IN PROGRESS/...} | Phase {N}/{total} |
| SHIP | {DONE/...} | {commit SHA} |

---

{Current step output}

---

{If completed:}
### YOLO Complete!

Issue #{number} has been fully processed:
- Fetched and reviewed
- Planned into {N} phases
- All phases executed
- Committed and pushed
- Issue closed on GitHub

**Commit:** {SHA}
**Time:** {elapsed}
</output>

<state-management>
## CRITICAL: Update state.json BEFORE each pipeline step

The desktop kanban board reads `.tiki/state.json` to render pipeline progress. If you skip a transition, the card freezes on the prior step and the user sees a stale pipeline. **Run the per-step shim invocation below BEFORE dispatching each step, every time.** Bump `lastActivity` on every change. Use nested `issue: { number, title }`, never top-level fields.

### Transition table

| Step    | `status`    | `pipelineStep` | `phase`                                         |
|---------|-------------|----------------|-------------------------------------------------|
| GET     | `pending`   | `GET`          | —                                               |
| REVIEW  | `reviewing` | `REVIEW`       | —                                               |
| PLAN    | `planning`  | `PLAN`         | `{ current: 1, total: N, status: "pending" }`   |
| AUDIT   | `planning`  | `AUDIT`        | `{ current: 1, total: N, status: "pending" }`   |
| EXECUTE | `executing` | `EXECUTE`      | `{ current: N, total: T, status: "executing" }` |
| SHIP    | `shipping`  | `SHIP`         | —                                               |
| Done    | `completed` | `SHIP`         | (cleared)                                       |

### Per-step step calls (REQUIRED)

Run the matching call BEFORE dispatching that step. `state.mjs step` is the single state boundary: it appends the intent journal line (#272) and writes the transition (and, for AUDIT ok, the plan's `audited` flag) in one locked call, validates the move against the transition table and the step/status table, preserves `parentRelease`, and prints a `TIKI-STATE:` line. Never call `state.mjs transition` or `state.mjs journal` directly.

**Before GET** (fresh issue — creates the entry; `--title` gives it a real title):

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} GET --title "{title}"
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command. (A completed issue is restarted only when the user asks: re-run with `--reopen`.)

**Invoked by `/tiki:release`** (the arguments include `--parent-release {version}`): use this GET line instead, and pass the same flag on if you dispatch `/tiki:get` (`/tiki:get {number} --parent-release {version}`):

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} GET --title "{title}" --parent-release {version}
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.

**If the shim path does not resolve** (e.g. a plugin-only project where `.claude/tiki/scripts/` was not installed, so `node .claude/tiki/scripts/state.mjs` errors with "Cannot find module"), DO NOT skip the state update — fall back to the direct-JSON write in **Legacy: direct JSON** below. (The reconciler hook still corrects state from artifacts, but emitting the step keeps the kanban live mid-step.)

**Before REVIEW** (also the "start over" path for in-flight work: `executing|planning → reviewing` is legal):

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} REVIEW
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.

**Before PLAN** (phase total `N` is provisional — plan.md closes PLAN with the real count):

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} PLAN \
  --phase-current 1 --phase-total {N} --phase-status pending
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.

**Before AUDIT** (same `status: planning`, but `pipelineStep` advances to `AUDIT`); on a PASS verdict, close it with `--outcome ok`, which also marks the plan audited:

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} AUDIT
# PASS only:
node .claude/tiki/scripts/state.mjs step issue:{number} AUDIT --outcome ok
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.

**Before EXECUTE** (each phase — `{current}` is the phase about to run, `{total}` is the plan's phase count):

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} EXECUTE \
  --phase-current {current} --phase-total {total} --phase-status executing
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.

**Before SHIP** (after all phases pass). The SHIP step itself (`ship.md`) finalizes state with `state.mjs ship-finalize` BEFORE its `git commit`; if you run SHIP inline instead of dispatching `/tiki:ship`, run that same call before committing. Never close SHIP with `step ... SHIP --outcome ok` after the commit.

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} SHIP
# Before the ship commit (ship.md does this; idempotent if run twice):
node .claude/tiki/scripts/state.mjs ship-finalize issue:{number} --title "{title}"
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.

Run the matching call above before dispatching each step, **regardless of how you dispatch it** (Skill, raw Agent/Task, or inline). Double-emission is a safe no-op (same-status moves are legal); omission freezes the kanban on the prior step. Never skip the parent emit on the assumption that something downstream will do it.

### Legacy: direct JSON

Match the canonical shape. Atomic write (`.tmp` + rename).

```json
{ "activeWork": { "issue:{number}": {
  "type": "issue",
  "issue": { "number": {number}, "title": "{title}" },
  "status": "executing", "pipelineStep": "EXECUTE",
  "phase": { "current": 2, "total": 3, "status": "executing" },
  "createdAt": "{ISO}", "lastActivity": "{ISO}"
} } }
```

### Parent release detection & preservation

`/tiki:release` invokes `/tiki:yolo {number} --parent-release {version}`. Pass the flag to the GET step call (above) and to `/tiki:get`. If it is missing, the shim still sets `parentRelease` when exactly one unfinished `release:*` entry lists this issue in `release.issues`. **It MUST persist through every step** (every later step call preserves it).

### Completion

`state.mjs ship-finalize` does the whole teardown in one call:

| `parentRelease`? | After SHIP |
|------------------|------------|
| **No** | Removes `issue:{number}` from `activeWork`. Adds it to `history.recentIssues` + `history.lastCompletedIssue`. Archives the plan. |
| **Yes** | Keeps the entry with `status: "completed"`, `pipelineStep: "SHIP"` and `parentRelease`. Still adds it to history and archives the plan. The release's ship cleans up children. |
</state-management>

<errors>
  <error type="no-argument" state="none">
    No issue number provided. Please specify an issue number:
    ```
    /tiki:yolo 42
    ```
  </error>
  <error type="already-in-progress" state="none">
    Issue #{number} is already being worked on.

    Current status: {status}
    Current phase: {phase}

    Options:
    - Resume: `/tiki:execute {number}`
    - Start over: `/tiki:yolo {number} --force` (re-runs from REVIEW; `executing → reviewing` is legal)
  </error>
  <error type="pipeline-paused">
    ```bash
    node .claude/tiki/scripts/state.mjs step issue:{number} {STEP} --outcome pause --reason "{reason}"
    ```

    YOLO pipeline paused at {step}:
    {reason}

    To continue: Fix the issue and run `/tiki:yolo {number} --resume`
    To abort: `/tiki:yolo {number} --abort`
  </error>
</errors>

<next-actions>
**On successful completion:**
- question: "YOLO complete! Issue #{number} shipped. What's next?"
- options:
  - label: "YOLO another issue"
    description: "Run the full pipeline on another issue"
  - label: "Get an issue"
    description: "Fetch an issue without full automation"
  - label: "Done"
    description: "End the session"

**On pause:**
- question: "YOLO paused at {step}. How would you like to proceed?"
- options:
  - label: "Fix and resume"
    description: "Address the issue and continue"
  - label: "Skip this step"
    description: "Move to the next step (if possible)"
  - label: "Abort pipeline"
    description: "Stop and clean up"
  - label: "Switch to manual"
    description: "Continue with individual commands"
</next-actions>
