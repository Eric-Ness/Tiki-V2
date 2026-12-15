---
name: ship
description: Commit changes, push, and close a GitHub issue
argument: <issue-number>
tools: Bash, Read, Write, AskUserQuestion
---

# Ship Issue

Finalize an issue by committing changes, pushing to remote, and closing the GitHub issue. This includes verification that all success criteria were met.

<instructions>
  <step>Load state and plan for issue #{number}</step>
  <step>Verify all phases are complete (or skipped with acknowledgment)</step>
  <step>Run final verification:
    - All success criteria marked as verified
    - Tests pass
    - Build succeeds
    - No uncommitted changes from unrelated work
  </step>
  <step>**SHIP gate (#314):** confirm the manual criteria with the user, then run `plan.mjs ship-check` (see `<ship-gate>`). If it refuses, record the pause and stop: do not commit.</step>
  <step>Run the full test suite (see `<ship-gate>
## SHIP gate: evidence, not reports (#314)

**1. Manual criteria.** For each `manual` or legacy (no `kind`) criterion that is not `verified`, ask the user with `AskUserQuestion` whether it holds (say what to look at). For each one they confirm:

```bash
node .claude/tiki/scripts/plan.mjs verify-manual {number} {SC id} --by user --note "{what they checked}"
```

**Stop rule:** if this exits non-zero, STOP. Show the output to the user and do not continue this command.

A criterion the user does not confirm is not marked; name it as a follow-up in the ship report and the close comment. In a hands-off release run, skip the questions and list the unconfirmed manual criteria as follow-ups.

**2. The gate.** Every `auto` criterion needs passing check evidence (from `plan.mjs verify-criteria {number} --run`) for its current command, newer than its red evidence; under `tdd: required` it also needs failing red evidence.

```bash
node .claude/tiki/scripts/plan.mjs ship-check {number}
```

Its JSON lists `handoffs`: criteria the user abandoned with `plan.mjs abandon` (they cannot be met in this issue), and requirements the plan marked out of scope. They do not block the gate, but they are **not done**: name each one, with its reason, in the ship report and in a "Handoffs (not done)" section of the close comment. Never describe the issue as fully complete while it has handoffs, and never abandon a criterion yourself to get past this gate: only the user decides that (`node .claude/tiki/scripts/plan.mjs abandon {number} SC3 --reason "..." --by <user>`).

**Stop rule:** if this exits non-zero, the gate refused: do NOT commit and do NOT run `ship-finalize` (it applies the same gate and would refuse too). Record the pause, show the listed problems, and tell the user to run `/tiki:execute {number}` (or `node .claude/tiki/scripts/plan.mjs verify-criteria {number} --run` once the code is fixed):

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} SHIP --outcome pause --reason "ship gate: criteria lack passing evidence"
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.

There is no override flag. A check that is itself wrong is fixed in the plan (re-plan and re-audit), not skipped at SHIP.
</ship-gate>

<pre-ship-tests>` block) before committing. Halt and prompt the user if tests fail.</step>
  <step>**Fire the `pre-ship` lifecycle hook** before staging/committing (see `<lifecycle-hooks>`). If it BLOCKS (non-zero exit), record the pause with the literal `step ... SHIP --outcome pause` line there and stop — do not commit.</step>
  <step>**Back up state before the teardown:** create a timestamped backup of `state.json` (keep the last 10, delete older ones):
    ```bash
    mkdir -p .tiki/backups
    cp .tiki/state.json ".tiki/backups/state.$(date -u +%Y-%m-%dT%H-%M-%S).json"
    ```
  </step>
  <step>**Finalize Tiki state BEFORE committing** with the one `state.mjs ship-finalize` call (see `<state-management>`). It records the issue in history, removes it from `activeWork` (or marks a release child `completed`, keeping `parentRelease`) and archives the plan, in one call. Never do these steps by hand.</step>
  <step>Stage and commit with a descriptive message (see `<commit-step>`). The commit includes the plan's move to `.tiki/plans/archive/`, so the working tree is clean afterwards. (`.tiki/state.json` and `.tiki/journal.ndjson` are runtime files and are not tracked.)</step>
  <step>Push to remote</step>
  <step>**Fire the `post-ship` lifecycle hook** after a successful push, passing the commit SHA (see `<lifecycle-hooks>`).</step>
  <step>Close the GitHub issue with a summary comment</step>
</instructions>

<pre-ship-verification>
Before shipping, verify:

**Execution Complete:**
- [ ] All phases marked as completed or intentionally skipped
- [ ] No phases in failed state

**Success Criteria Met:**
- [ ] Every `auto` criterion has passing check evidence newer than its red run (`plan.mjs ship-check`, enforced again by `ship-finalize`)
- [ ] Every `manual` (and legacy) criterion was confirmed by the user, or is carried as a named follow-up

**Code Quality:**
- [ ] Tests pass (if applicable)
- [ ] Build succeeds (if applicable)
- [ ] Linting passes (if applicable)
- [ ] No TypeScript errors (if applicable)

**Git State:**
- [ ] All changes related to this issue are staged
- [ ] No unrelated changes mixed in
- [ ] Working directory is clean after commit
</pre-ship-verification>

<pre-ship-tests>
## Pre-Ship Test Run

Before staging and committing, run the full project test suite. This catches regressions that phase-level verification may have missed.

### 1. Read configuration

Read `.tiki/config.json` and look for `workflow.tests`. Defaults if file/section is absent:

```json
{
  "enabled": true,
  "command": null,
  "runBeforeShip": true,
  "timeoutSeconds": 300
}
```

If `workflow.tests.enabled` is `false` OR `workflow.tests.runBeforeShip` is `false`, skip this block (record `{ status: "skipped", reason: "pre-ship tests disabled" }` in the ship report and continue).

### 2. Resolve the test command

Same logic as `execute.md`'s `<test-integration>` block:

- If `workflow.tests.command` is set, use it directly.
- Otherwise auto-detect in priority order: `package.json scripts.test` → vitest → jest → `Cargo.toml` → `go.mod` → pytest. If none match, record `{ status: "skipped", reason: "no framework detected" }` and continue (do not block ship).

### 3. Run the full suite

Run the resolved command from the project root with timeout `workflow.tests.timeoutSeconds` (default 300). Unlike phase tests, this is the **full** suite — do not pass any phase-scoped filters.

### 4. Parse and report

Parse output using the same patterns described in `<test-integration>`. Surface a `testResults` block in the ship report:

```typescript
testResults: {
  framework: string;
  command: string;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  status: "passed" | "failed" | "skipped";
}
```

### 5. On test failure — halt and prompt

If `testResults.status === "failed"`, **do not commit**. Surface the failing test output (last ~50 lines) and present an `AskUserQuestion`:

- question: "Pre-ship tests failed. How would you like to proceed?"
- options:
  - label: "Pause to fix tests (Recommended)"
    description: "Stop the ship and fix the failing tests before committing"
  - label: "Skip tests and ship anyway"
    description: "Proceed with commit despite failing tests (risky)"
  - label: "Abort ship"
    description: "Cancel the ship operation entirely"

Behavior by choice:
- **Pause**: record `paused` at SHIP and exit. The user fixes the tests and re-runs `/tiki:ship`, whose first step call moves `paused → shipping` and whose last one reaches `completed`.

  ```bash
  node .claude/tiki/scripts/state.mjs step issue:{number} SHIP --outcome pause --reason "pre-ship tests failed"
  ```
  **Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.
- **Skip and ship anyway**: Continue to commit. Note the override in the commit body and the GitHub close comment.
- **Abort**: record `paused` at SHIP with an abort reason and exit without committing. (`shipping → executing` is not a legal move; `/tiki:execute` resumes from `paused`.)

  ```bash
  node .claude/tiki/scripts/state.mjs step issue:{number} SHIP --outcome pause --reason "ship aborted by user"
  ```
  **Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.
</pre-ship-tests>

<lifecycle-hooks>
## Lifecycle Hooks (`.tiki/hooks/`)

SHIP fires two lifecycle hooks via the hook runner. Hooks are **opt-in** — the runner reads `.tiki/hooks/hooks.json`, and if a hook is missing, absent, or `enabled !== true` it prints nothing and exits 0, so this section is a no-op on projects without configured hooks. See `docs/HOOKS.md` for the registry shape, the `.ps1`-vs-`.sh` resolution, and the failure policy.

**Fire points (run the runner with the Bash tool):**

```bash
# BEFORE staging/committing (after pre-ship tests pass):
node .claude/tiki/scripts/run-hook.mjs pre-ship \
  --env TIKI_ISSUE={number} --env TIKI_TITLE="{issue title}"

# AFTER a successful push (capture the commit SHA first):
SHA=$(git rev-parse HEAD)
node .claude/tiki/scripts/run-hook.mjs post-ship \
  --env TIKI_ISSUE={number} --env TIKI_COMMIT_SHA="$SHA"
```

**Failure policy:** a non-zero exit from `pre-ship` is BLOCKING — the runner exits non-zero. When that happens, **PAUSE the pipeline** (status `paused`, step stays `SHIP`), surface the hook's output, and do NOT commit:

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} SHIP --outcome pause --reason "pre-ship hook blocked"
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.

`post-ship` is non-blocking — a non-zero exit only warns (runner exits 0); the issue is already pushed, so log the warning and continue to close the issue.
</lifecycle-hooks>

<commit-format>
Generate a commit message following this format:

```
{type}: {short description} (#{issue-number})

{Longer description if needed, explaining what was done}

{Bulleted list of major changes}

Closes #{issue-number}
```

**Type prefixes:**
- `feat:` - New feature
- `fix:` - Bug fix
- `refactor:` - Code restructuring
- `docs:` - Documentation
- `test:` - Tests
- `chore:` - Maintenance

**Example:**
```
feat: Add user authentication (#{number})

Implements login, logout, and session management with JWT tokens.

- Add auth middleware
- Create login/logout endpoints
- Add session storage
- Include auth tests

Closes #42
```
</commit-format>

<github-close-comment>
Post a comment when closing the issue:

```markdown
## Completed

This issue has been implemented and shipped.

### Summary
{Brief description of what was done}

### Changes
{List of files created or modified}

### Verification
{For each criterion: ☑/☐ id, description, and its evidence: "check passed {time}" with the command for auto, "confirmed by {who}" for manual}
{Unconfirmed manual criteria, if any, as follow-ups}

### Handoffs (not done)
{Only if ship-check listed handoffs: each abandoned criterion (its reason and who decided it) and each out-of-scope requirement (its reason). Omit the section when there are none.}

---
*Shipped via Tiki*
```
</github-close-comment>

<output>
## Ship: Issue #{number}

### Pre-Ship Verification

| Check | Status |
|-------|--------|
| All phases complete | {PASS/FAIL} |
| Success criteria met | {PASS/FAIL} |
| Tests pass | {PASS/SKIP/FAIL} |
| Build succeeds | {PASS/SKIP/FAIL} |
| Git state clean | {PASS/FAIL} |

### Changes to Commit

**Files ({count}):**
{list of files}

**Commit Message:**
```
{generated commit message}
```

---

{After commit and push:}

### Shipped!

**Commit:** {short SHA}
**Branch:** {branch name}
**Issue:** Closed

*Issue #{number} has been shipped successfully.*
</output>

<state-management>
`state.mjs step` is the single state boundary for SHIP: each call appends the intent journal line and writes state in one locked step, then prints a `TIKI-STATE:` line. Never call `state.mjs transition` or `state.mjs journal` directly.

**REQUIRED — the SHIP step call is the FIRST action, before committing anything.** Emit it unconditionally regardless of how this command was invoked; re-running is a safe no-op. It also resumes a ship that was paused or failed earlier (`paused → shipping`, `failed → shipping`). See `yolo.md` `<state-management>` for the canonical shape and the parent-release contract.

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} SHIP
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.

**After the pre-ship checks pass and BEFORE `git commit`**, finalize with ONE call. It appends the history record, then removes `issue:{number}` from `activeWork` (a release child stays with `status: "completed"` and its `parentRelease`), then archives the plan to `.tiki/plans/archive/` (in the main repo's `.tiki`, also from a worktree), then journals SHIP `ok`. Re-running it is safe: it only finishes what is missing. It applies the SHIP gate first (#314): when an `auto` criterion lacks passing evidence it prints `TIKI-STATE: REJECTED ... ship gate: ...`, writes nothing, and exits 1; then use the `ship-gate` error branch.

```bash
node .claude/tiki/scripts/state.mjs ship-finalize issue:{number} --title "{issue title}"
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.

Because the finalize runs before the commit, a ship that stops after the commit (push failed, session killed) leaves nothing half-done: the history record, the removed entry and the archived plan already agree, so the reconciler has nothing to resurrect. Do not call `state.mjs remove`, `state.mjs append-history` or `step ... SHIP --outcome ok` here, and never move the plan file yourself.
</state-management>

<commit-step>
Run this only after `ship-finalize` succeeded. Stage everything for this issue, including the archived plan (it shows up as a rename under `.tiki/plans/`), then commit:

```bash
git add -A
git status --porcelain
git commit -F commit-message.txt
```

Write the message (see `<commit-format>`) to a temporary file outside the repo, or pass it on stdin. After the commit, `git status --porcelain` must print nothing.
</commit-step>

<errors>
  <error type="no-argument" state="none">
    No issue number provided. Please specify an issue number:
    ```
    /tiki:ship 42
    ```
  </error>
  <error type="not-complete">
    ```bash
    node .claude/tiki/scripts/state.mjs step issue:{number} SHIP --outcome pause --reason "execution not complete"
    ```

    Cannot ship issue #{number}: execution not complete.

    Incomplete phases: {list}

    Please complete execution first:
    ```
    /tiki:execute {number}
    ```
  </error>
  <error type="verification-failed">
    ```bash
    node .claude/tiki/scripts/state.mjs step issue:{number} SHIP --outcome pause --reason "pre-ship verification failed"
    ```

    Pre-ship verification failed:
    {list of failed checks}

    Please fix these issues before shipping.
  </error>
  <error type="ship-gate">
    ```bash
    node .claude/tiki/scripts/state.mjs step issue:{number} SHIP --outcome pause --reason "ship gate: criteria lack passing evidence"
    ```

    SHIP gate refused issue #{number}: {problems from plan.mjs ship-check}

    Fix the code, then re-run the checks (`/tiki:execute {number}`, or `node .claude/tiki/scripts/plan.mjs verify-criteria {number} --run`) and `/tiki:ship {number}` again.
  </error>
  <error type="tests-failed">
    ```bash
    node .claude/tiki/scripts/state.mjs step issue:{number} SHIP --outcome pause --reason "pre-ship tests failed"
    ```

    Tests are failing. Please fix before shipping (then re-run `/tiki:ship {number}`: `paused → shipping → completed`):
    ```
    {test output summary}
    ```
  </error>
  <error type="push-failed">
    ```bash
    node .claude/tiki/scripts/state.mjs step issue:{number} SHIP --outcome fail --reason "git push failed"
    ```

    Failed to push to remote:
    {error message}

    The ship commit already contains the finalized state (ship-finalize ran before it), so only the push is left: resolve the problem, run `git push`, then close the issue.
  </error>
</errors>

<next-actions>
**Before shipping (verification failed):**
- question: "Pre-ship verification failed. How would you like to proceed?"
- options:
  - label: "Fix issues"
    description: "Address the verification failures"
  - label: "Ship anyway (risky)"
    description: "Proceed despite failures"
  - label: "Review changes"
    description: "See what will be committed"

**After successful ship:**
- question: "Issue #{number} shipped! What's next?"
- options:
  - label: "Get next issue"
    description: "Fetch another GitHub issue"
  - label: "View history"
    description: "See recently completed issues"
  - label: "Done for now"
    description: "End the session"
</next-actions>
