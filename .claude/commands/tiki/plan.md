---
name: plan
description: Break a GitHub issue into executable phases
argument: <issue-number>
tools: Bash, Read, Write, Glob, Grep, AskUserQuestion
---

# Plan Issue

Break a GitHub issue into a sequence of executable phases. Each phase should be small enough to execute with fresh context while maintaining progress toward the success criteria.

<instructions>
  <step>Load the issue and any existing review from state:
    - Check `.tiki/state.json` for `issue:{number}`
    - If the issue is NOT in state.json, fetch it via `gh issue view {number} --json number,title,body,state,url,labels,createdAt,updatedAt` and create the activeWork entry
    - If review was done, use its success criteria and complexity assessment
    - If no review exists, perform a quick analysis first
  </step>
  <step>**Immediately** update `.tiki/state.json` to set `status: "planning"` and `pipelineStep: "PLAN"` so the issue appears in Active Work right away (see early-state-update below)</step>
  <step>**Retrieve relevant research** from `.tiki/research/` before designing phases (see `<research-retrieval>` below). Surface findings under a `## Research Context` heading in the planning output.</step>
  <step>Design phases following the planning principles below</step>
  <step>For each phase, define:
    - Clear title and description
    - Specific files to create or modify
    - Verification criteria (how to know it's done)
    - Which success criteria it addresses
    - Dependencies on other phases (if any)
  </step>
  <step>Give every success criterion a `kind`, and every `auto` criterion a `check: { command, expect }` (see `<executable-criteria>`). AUDIT fails a plan whose auto criterion has no check.</step>
  <step>Make the first phase the test-first phase (`testFirst: true`) that writes the failing checks (see `<test-first>`), unless no criterion is `auto`</step>
  <step>Build a coverage matrix ensuring all success criteria are addressed</step>
  <step>Save the plan with `plan.mjs write` (see `<plan-file-write>`). Never create the plan file with the Write tool: from a release-wave worktree a relative path misses the main repo's `.tiki`.</step>
  <step>Present the plan summary and ask for approval</step>
</instructions>

<research-retrieval>
**Before designing phases, check `.tiki/research/` for relevant prior findings.** This step grounds planning in knowledge captured by earlier `/tiki:review`, `/tiki:plan`, and `/tiki:research` runs.

Procedure:

1. **List** files matching `.tiki/research/*.md` using the Glob tool. If the directory does not exist or is empty, **skip silently** — no error, no output.
2. **Read the front-matter** of each file (just the YAML lines between the first two `---` delimiters — you do not need the body yet). Extract `topic`, `tags`, and `issues`.
3. **Determine relevance** for the current issue. A doc is relevant if any of these are true:
   - The doc's `issues` array contains the current issue number `{number}`.
   - The doc's `issues` array contains an issue number that is referenced in this issue's body or labels (e.g. "depends on #87").
   - One or more of the doc's `tags` matches a label, file path, technology, or domain term from the issue.
   - The `topic` slug clearly relates to the issue's subject matter.
4. **Read the full body** of each relevant doc.
5. **Surface findings** in a `## Research Context` block in the planning output, before phase design begins. List each relevant doc by topic with a 1-2 sentence takeaway, and quote any constraint that should shape phase boundaries.
6. **Use the findings** when defining phases — especially to avoid re-discovering known constraints, to honor existing patterns, and to set realistic verification criteria.

If no relevant docs are found, proceed without a Research Context block (do not output an empty heading).
</research-retrieval>

<planning-principles>
**Phase Size:**
- Each phase should be completable in a single focused session
- Aim for 1-3 files per phase maximum
- Prefer smaller phases over larger ones
- A sub-agent should be able to execute it with minimal context

**Phase Independence:**
- Each phase should produce a working (if incomplete) state
- Avoid phases that leave the codebase broken
- Tests should pass after each phase (if applicable)

**Phase Ordering:**
- Test-first: phase 1 writes the failing checks (`<test-first>`)
- Foundation next: types, interfaces, schemas
- Core logic second: main functionality
- Integration third: connecting pieces
- Polish last: error handling, edge cases, docs

**Verification:**
- Every phase needs clear "done" criteria
- Prefer automated verification (tests, type checks, builds)
- Manual verification only when necessary
</planning-principles>

<executable-criteria>
## Executable success criteria (#314)

A criterion is proven by running a check, never by a phase reporting it finished. Carry REVIEW's criteria into the plan with these fields:

- `kind: "auto"` + `check: { "command": "...", "expect": "..." }`. The check passes when `command` exits 0 AND its combined stdout+stderr contains `expect` (a plain substring, or a `/regex/flags` literal such as `/Tests\s+3 passed/`). Optional `timeoutSeconds` (default 120). The command runs from the repository root in a shell (Git Bash on Windows), so write bash syntax and keep it read-only: tests, greps, builds.
- `kind: "manual"` only for what no script can decide (visual, wording, judgment). SHIP asks the user to confirm it.

Rules that scripts enforce:
- AUDIT (`plan.mjs audit-check`, and the `AUDIT --outcome ok` step call) fails a plan with an `auto` criterion without `check.command` and `check.expect`, or whose `expect` regex does not compile.
- `plan.mjs red-check` runs every check BEFORE implementation; each must fail then (a check that already passes proves nothing).
- `plan.mjs verify-criteria --run` runs them after implementation and is the only thing that marks an auto criterion verified.
- SHIP refuses unless every auto criterion has passing evidence newer than its red run.

A criterion without `kind` is a legacy (pre-#314) criterion: it still loads, counts as manual, and AUDIT warns about it.
</executable-criteria>

<test-first>
## Phase 0: write failing checks

When any criterion is `auto`, the plan starts with the test-first phase. It is called "phase 0" by convention but numbered `1`, because phase numbers start at 1:

- `"testFirst": true`, title "Write failing checks".
- It writes ONLY the tests (or fixtures) that the auto checks run, and lists exactly those files in `files`. No implementation.
- `addressesCriteria` is empty: writing a test does not satisfy a criterion. Later phases implement the change and address the criteria.
- Its verification: "each auto check fails on the current code" (EXECUTE proves it with `plan.mjs red-check`).

After red-check, the test-first phase's `files` become the plan's `lockedFiles`: while the issue is at EXECUTE, a `PreToolUse` hook blocks Edit/Write to them, so no later phase or auto-heal can change the answer key to make it pass. Under `workflow.verification.tdd: "off"` in `.tiki/config.json` (docs-only or config-only projects) the phase and red-check are skipped.
</test-first>

<phase-template>
For each phase, capture:

```json
{
  "number": 1,
  "title": "Short descriptive title",
  "status": "pending",
  "content": "Detailed instructions for what to do in this phase...",
  "verification": [
    "Specific check 1",
    "Specific check 2"
  ],
  "addressesCriteria": ["SC1", "SC2"],
  "files": [
    "path/to/file1.ts",
    "path/to/file2.ts"
  ],
  "dependencies": []
}
```
</phase-template>

<output>
## Plan: Issue #{number}

### Overview
**Issue:** {title}
**Complexity:** {Low | Medium | High}
**Total Phases:** {count}

### Success Criteria Coverage
| Criterion | Phases |
|-----------|--------|
| SC1: {description} | {phase numbers} |
| SC2: {description} | {phase numbers} |
| ... | ... |

### Phases

#### Phase 1: {title}
**Files:** {file list}
**Addresses:** {criteria IDs}

{Brief description of what this phase accomplishes}

**Verification:**
- [ ] {check 1}
- [ ] {check 2}

---

#### Phase 2: {title}
...

---

*Plan saved by `plan.mjs write` (path printed in its output)*
</output>

<research-capture>
**As a side-effect of PLAN, capture planning-relevant constraints discovered while designing phases.**

While exploring the codebase to design phase boundaries, you likely uncovered constraints that future plans (or future runs of this same plan) will benefit from — phase ordering rules, build-step dependencies, schema migration gotchas, framework command mirror requirements, "this must happen before that" knowledge, etc. Persist these by writing one or more research docs to `.tiki/research/<topic>.md`.

Each research doc uses this YAML front-matter schema, then a free-form markdown body:

```yaml
---
topic: <kebab-case-slug>
tags: [tag1, tag2, tag3]
issues: [{number}]
created: <ISO 8601 timestamp>
---
```

Rules:
1. **Topic slug** is kebab-case derived from the constraint or pattern (e.g. `mirror-sync`, `phase-ordering`, `cargo-check-windows`).
2. **Tags** are 2-5 short lowercase strings reflecting the categorization (planning, build, schema, etc.).
3. **Issues** array includes the current issue number `[{number}]`.
4. **Created** is the current ISO 8601 timestamp.
5. **Skip** writing if the plan was straightforward and surfaced no constraints worth preserving — a trivial 2-phase plan that just edits one component does not need a research doc. Quality > quantity.
6. **Append, do not overwrite.** If `.tiki/research/<topic>.md` already exists, read it and append a new section under a `## YYYY-MM-DD findings` heading rather than replacing the file. Extend the front-matter `issues` array if the current issue is not already listed.
7. Focus on **planning-relevant** knowledge here — REVIEW captures domain understanding, PLAN captures the constraints that shaped phase boundaries.
</research-capture>

<early-state-update>
**REQUIRED — one step call as the FIRST action, before designing any phases.** `state.mjs step` is the single state boundary for PLAN: it appends the intent journal line and moves the `issue:{number}` entry to `planning` / `PLAN` (creating it if missing) in one locked write, then prints a `TIKI-STATE:` line. Emit it unconditionally regardless of how this command was invoked. Re-planning an issue that is already executing is legal (rework back-edge, #305); re-running is a safe no-op.

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} PLAN --title "{title}"
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.
</early-state-update>

<plan-file-format>
**IMPORTANT:** The plan JSON file MUST use these exact field names. Do NOT use alternatives.

```json
{
  "schemaVersion": 1,
  "issue": {
    "number": 42,
    "title": "Issue title here",
    "url": "https://github.com/owner/repo/issues/42"
  },
  "createdAt": "2026-01-01T00:00:00.000Z",
  "successCriteria": [
    {
      "id": "SC1",
      "category": "functional",
      "description": "What must be true for success",
      "kind": "auto",
      "check": {
        "command": "pnpm -C apps/desktop vitest run src/utils/__tests__/widget.test.ts",
        "expect": "/Tests\\s+\\d+ passed/"
      }
    },
    {
      "id": "SC2",
      "category": "functional",
      "description": "The widget looks right in the sidebar",
      "kind": "manual"
    }
  ],
  "phases": [
    {
      "number": 1,
      "title": "Write failing checks",
      "status": "pending",
      "testFirst": true,
      "content": "Write the widget test that SC1's check runs. No implementation.",
      "verification": ["Each auto check fails on the current code (plan.mjs red-check)"],
      "addressesCriteria": [],
      "files": ["apps/desktop/src/utils/__tests__/widget.test.ts"]
    },
    {
      "number": 2,
      "title": "Phase title",
      "status": "pending",
      "content": "Detailed instructions for this phase...",
      "verification": [
        "Specific check 1",
        "Specific check 2"
      ],
      "addressesCriteria": ["SC1", "SC2"],
      "files": ["path/to/file.ts"],
      "dependencies": [1]
    }
  ],
  "coverageMatrix": {
    "SC1": [2],
    "SC2": [2]
  },
  "requirements": [
    { "id": "R1", "text": "The widget reports drift", "criteria": ["SC1", "SC2"] },
    { "id": "R2", "text": "Drift alerts by email", "outOfScope": "needs the notifier from #401" }
  ]
}
```

**Field name rules:**
- Use `issue` object (NOT `issueNumber` as a bare number)
- Use `number` for phase number (NOT `id`)
- Use `title` for phase title (NOT `name`)
- Use `content` for phase body (NOT `description`)
- Use `verification` as an **array of strings** (NOT a single string)
- Use `addressesCriteria` (NOT `addresses_criteria`)
- `category` is one of `functional`, `testing`, `performance`, `security`, `documentation`, `other`
- `kind` is `auto` or `manual`; an `auto` criterion MUST have `check.command` and `check.expect` (see `<executable-criteria>`)
- `requirements` is the REVIEW requirements inventory: each `R<n>` has `criteria` (existing SC ids) OR `outOfScope` (a reason), never both and never neither. Carry every requirement from the review; do not drop one to make AUDIT pass
- `testFirst: true` marks the phase-0 test-writing phase; never put `evidence`, `redEvidence`, `verified` or `lockedFiles` in a new plan (scripts write them)
</plan-file-format>

<plan-file-write>
Pipe the plan JSON into `plan.mjs write`. It resolves the MAIN repo's `.tiki` (also from a linked worktree), checks that `issue.number` matches, validates the whole plan against `plan.schema.json`, fills `createdAt` when absent, and writes the file atomically. A schema error exits 1 and writes nothing: fix the JSON and run it again.

```bash
node .claude/tiki/scripts/plan.mjs write {number} --json - <<'PLAN_JSON'
{ ...the plan object... }
PLAN_JSON
```

**Stop rule:** if this exits non-zero, STOP. Show the output to the user and do not continue this command until the plan validates.
</plan-file-write>

<state-management>
After writing the plan file, close the step with its phase progress (`current: 1`, `total: N`, `status: "pending"`). Work stays `planning` until AUDIT; AUDIT marks the plan audited.

```bash
node .claude/tiki/scripts/state.mjs step issue:{number} PLAN --outcome ok \
  --phase-current 1 --phase-total {total} --phase-status pending
```

**Stop rule:** if this exits non-zero or prints `TIKI-STATE: REJECTED`, STOP. Show the output to the user and do not continue this command.
</state-management>

<errors>
  <error type="no-argument" state="none">
    No issue number provided. Please specify an issue number:
    ```
    /tiki:plan 42
    ```
  </error>
  <error type="not-found">
    ```bash
    node .claude/tiki/scripts/state.mjs step issue:{number} PLAN --outcome fail --reason "issue not found on GitHub"
    ```

    Issue #{number} not found on GitHub. Please check:
    - The issue number is correct
    - You have access to this repository
  </error>
  <error type="no-requirements">
    ```bash
    node .claude/tiki/scripts/state.mjs step issue:{number} PLAN --outcome pause --reason "requirements unclear"
    ```

    Cannot create a plan without clear requirements. Please either:
    - Add more detail to the GitHub issue
    - Run `/tiki:review {number}` to analyze the issue first
  </error>
</errors>

<next-actions>
After presenting the plan, offer these options:

1. **Audit plan** - Validate the plan before execution (`/tiki:audit {number}`)
2. **Edit plan** - Modify phases or criteria
3. **Execute now** - Skip audit and start execution (`/tiki:execute {number}`)
4. **Start over** - Discard plan and re-review

Present using AskUserQuestion with:
- question: "Plan created. What would you like to do?"
- header: "Next step"
- options:
  - label: "Audit plan (Recommended)"
    description: "Validate the plan before execution"
  - label: "Edit plan"
    description: "Modify phases, criteria, or dependencies"
  - label: "Execute now"
    description: "Skip audit and start phase execution"
  - label: "Start over"
    description: "Discard this plan and re-analyze the issue"
</next-actions>
