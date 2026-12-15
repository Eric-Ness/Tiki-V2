# Self-Improvement for Tiki: Generator, Verifier, Coach

> **Status:** design proposal, 2026-12-15. **Slices 2-5 of Loop A (A1, A2, A3, A4.1, A6)
> are implemented by #314**; see "Loop A as built" below and [DESIGN.md](DESIGN.md)
> "Verification and tests". Everything else is still a proposal. Paths marked "(new)" do
> not exist yet. Tracking: #306 (trace auditor) and #314 (verification), epic #315.
> **Source idea:** a YouTube explainer (Austin Marchese) summarising a Stanford course on
> self-improving agents, pasted into a review session. The notes in Part 1 restate its
> ideas in our own words; its statistics are the presenter's and are not verified here.
> **Companion docs:** [ARCHITECTURE-REVIEW-2026-06.md](ARCHITECTURE-REVIEW-2026-06.md)
> (why state drifts), [DESIGN.md](DESIGN.md) (how Tiki works today).

---

## Part 1 — Notes on the idea

### 1.1 Vocabulary

| Term | Meaning in the source | Tiki equivalent |
|---|---|---|
| **Agent** | A model plus tools plus context, pursuing a goal by acting, observing feedback and correcting course. | The main Claude Code session running a `/tiki:*` command; each EXECUTE phase sub-agent. |
| **Sub-agent** | A child agent with its own tools and permissions. | The `Task` calls in `execute.md` (one per phase). |
| **Skill** | A recipe an agent follows (`/draft-email`). Skills can call agents and agents can use skills. | Every file in `packages/framework/commands/`. A Tiki command *is* a skill. |

### 1.2 Two ways to make an agent improve

1. **Change the weights** (fine-tuning). Out of scope for us.
2. **Change what the model reads.** Three levers:
   - better **tools** (scripts, MCP servers, hooks),
   - better **context** (research docs, CLAUDE.md, memory),
   - better **skills** (the command files themselves).

Tiki can only use option 2, and it already does, but by hand: every fix to a command
file after a bad run is a manual, unmeasured version of this loop.

### 1.3 Verifiability decides how far you can automate

The source's central point: self-improvement works where an output can be checked as
right or wrong. Math and code are easy; taste-based knowledge work is hard. The
practical rule is to **find the most mechanical source of truth available** and grade
against it.

For Tiki this is good news. Almost everything that goes wrong is mechanically
checkable:

- Did the state file reach the step the artifacts imply? (plan exists, `audited: true`,
  phases completed, plan archived, issue closed on GitHub.)
- Did a test exist and fail *before* the implementation, and pass after?
- Does each success criterion have a command whose output proves it?
- Did every command append its journal line?

### 1.4 The four pieces

**Step 1 — the Generator.** The agent that does the job. It needs a narrow, explicit
job description with a reason behind every rule. The more specific the role, the better
it performs and the easier it is to grade.

**Step 2 — the Verifier.** A separate agent whose only job is to grade. Two parts:

- **The answer key** (evaluation set): input → expected output pairs. For code, a
  pass/fail test. For judgment work, a table of real questions and the answer the owner
  would give. It is a *living* document: every time the generator lets you down, that
  case becomes a new row. It is the source of truth for grading every future change.
- **The verifier itself**: reads the output and the answer key, says right or wrong, and
  *explains why*. The explanation is what makes a fix possible.

Rules: the verifier is **read-only**. It never edits the answer key or the generator. A
generator cannot grade itself: models are overconfident about their own work (the
source cites a study where an agent claimed improvement on all 54 of its self-improvement
cycles while more than half the changes were flat or worse; unverified, but it matches
our own experience below). Using a different agent, or several, as critic works better.

**Step 3 — the Coach.** Reads the verifier's findings and writes a **candidate** version
of the generator's instructions *next to* the live one, never in place of it. Rules:

1. **One change per candidate.** Change eight things and you can't tell which helped.
2. **Never touch the answer key or the verifier.** Otherwise the easy way to pass the
   test is to change the test.
3. **Keep a versions folder.** History of past candidates and their scores, so the coach
   can learn from what didn't work.

Why not let the verifier fix things? Its score stops meaning anything, and an agent that
can see the test and write the fix learns to pass the test instead of doing the job. Why
not let the generator fix itself? It is editing the thing that is doing the editing, a
moving target. Three separate agents also make **permissions** enforceable: the coach can
be denied write access to the answer key and the live generator by tool configuration,
not by politeness.

The candidate is then scored against the cases the generator failed **and** all
historical cases (regression). It is promoted only if it scores better.

**Step 4 — pick a level of autonomy.**

| Level | Who proposes | Who approves | Fits when |
|---|---|---|---|
| 1 | You notice, tell Claude "update the skill so this doesn't happen again" | You, implicitly | Cheap fixes, day one |
| 2 | Generator + verifier + coach run on past outputs and propose | **You approve each change** | The sweet spot; your judgment stays the final gate |
| 3 | The loop runs until all evals pass or a cap (≈10 iterations) | Nobody | Only with a hard pass/fail test; otherwise you stop understanding your own system |

The closing mental model: self-improvement is not "let the AI rewrite itself until it is
smarter". It is **a feedback loop whose intelligence is in how the loop is designed**,
including which decisions the AI makes and which you keep.

---

## Part 2 — Where Tiki stands today

Tiki already has a generator, a weak verifier, and no coach. Worse, its verifier is the
generator grading itself, which is exactly the failure the source warns about.

| Piece | What exists | Evidence | Gap |
|---|---|---|---|
| Generator | Commands (skills) + per-phase sub-agents | `packages/framework/commands/execute.md` sub-agent protocol | Fine. Job descriptions are long (execute.md is 610 lines, release.md 967), which works against "narrow role". |
| Answer key (per issue) | `successCriteria` from REVIEW, `verification[]` strings per phase from PLAN | `plan.md` schema; `audit.md` checks criteria are "specific and testable" | Criteria are prose. Nothing makes them executable, so nothing can grade them mechanically. |
| Verifier (per issue) | The phase sub-agent is told to "Verify your work against the criteria" and report results | `execute.md` sub-agent instructions, step 2 | **Self-grading.** The same agent that wrote the code says whether it passed. |
| Criterion "verified" flag | `plan.mjs verify-criteria` | `packages/framework/scripts/plan.mjs` (`deriveCriteriaVerification`) | A criterion is marked verified iff **every covering phase has status `completed`**. Verified means "a phase said it finished", not "a check proved it". |
| Tests | Test integration runs the suite after a phase | `execute.md` `<test-integration>` | Runs only when the phase's verification text mentions a test word. No test-first step, no proof a test failed before the change. This is why it's unclear whether TDD actually happens. |
| Coach (per issue) | Auto-heal (opt-in) retries on verification failure | `execute.md` `<auto-heal>` | The healer is the generator again, and for a test failure it may "fix the side that diverges", **including the test**. That is the "change the test to pass it" anti-pattern. |
| Verifier (framework/state) | Reconciler on `Stop`/`SubagentStop` hooks; Doctor in the desktop | `packages/framework/hooks/hooks.json`, `packages/framework/scripts/reconcile-state.mjs` | It is a mechanical, read-mostly verifier, the right shape. But it *repairs* rather than *reports*, so nobody learns which command dropped what. |
| Answer key (framework) | Golden drift fixtures (#302), source-scan guard tests | `packages/shared/fixtures/tiki-workspaces/`, `packages/framework/__tests__/` | Good start. Fixtures are hand-written after a bug, not grown from real runs. |
| Trace data | Intent journal `.tiki/journal.ndjson` | `reconcile-state.mjs` header | This repo's journal has **2 lines** despite dozens of shipped issues since it was added. The journal is itself an LLM-remembered step, so the trace source is unreliable. |
| Coach (framework) | None. Fixes to command files are made by hand after a bug report. | Issue history: ~⅓ of bugs are second occurrences (June review §3) | The missing piece. |

**Diagnosis in the source's terms:** Tiki's pipeline is a generator with a self-awarded
"world's best boss" mug. The recurring desync and the TDD uncertainty are the same
problem: completion is *reported* by the actor instead of *measured* by an independent
reader.

---

## Part 3 — Design: two loops

There are two different things that should improve, at two time scales:

- **Loop A (inner, per issue):** the *code* Tiki writes for a GitHub issue. Fast,
  highly verifiable (tests), can run at Level 3 with a cap.
- **Loop B (outer, per framework):** Tiki's *own command files*. Slow, moderately
  verifiable (state invariants), should run at **Level 2** with the owner approving.

### Loop A — independent verification inside EXECUTE

Goal: make "done" mean "an independent check passed", and make TDD observable.

**A1. Executable answer key.** Each success criterion gets an optional machine check,
the same shape as an unlazy gate:

```jsonc
"successCriteria": [
  {
    "id": "SC1",
    "text": "Archived releases never show an active badge",
    "check": { "command": "pnpm -C apps/desktop vitest run releaseBadge", "expect": "1 passed" },
    "kind": "auto"          // "auto" | "manual" (manual = visual/judgment, needs a human)
  }
]
```

REVIEW proposes criteria; PLAN must attach a `check` to every `auto` criterion; AUDIT
fails a plan where an `auto` criterion has no check, or where more than N criteria are
`manual` without a stated reason.

**A2. A RED phase that proves the test can fail.** PLAN emits phase 0, "write failing
checks": it writes the tests named by each `check`. A new `plan.mjs red-check <issue>`
runs every check and **requires each to fail**, recording `{exit, fingerprint, commit}`
as evidence. This is the one mechanical answer to "is it actually doing TDD": the
evidence either exists in the plan file or it doesn't. Pre-existing passing checks are
rejected (they can't prove anything).

**A3. Lock the answer key during EXECUTE.** Files written by phase 0 become
`lockedFiles` in the plan. A `PreToolUse` hook on `Edit|Write` (shipped in the plugin's
`hooks.json`) denies edits to locked files while the issue is at EXECUTE, with a message
telling the agent to stop and ask. Unlocking is an explicit, journaled user action. This
removes the "fix the test" path from auto-heal by construction, not by instruction.

**A4. A real verifier.** Two layers, cheapest first:

1. **Mechanical:** `plan.mjs verify-criteria --run` executes every `check` and sets
   `verified: true` only on exit 0 + expected output, storing evidence. Replaces today's
   "all covering phases completed" rule. Desktop shows evidence, not just a tick.
2. **Judgment (only for what scripts can't decide):** a read-only sub-agent defined in
   `.claude/agents/tiki-verifier.md` with `tools: Read, Grep, Glob, Bash` (no Edit/Write),
   given the diff, the criteria and the check results, asked to return
   `PASS|FAIL + reason` per criterion. It never sees the phase sub-agent's own
   self-assessment, to avoid anchoring. Use a different model tier from the generator
   where available.

**A5. Turn auto-heal into a coach.** On a failed check the coach (a separate sub-agent)
receives the verifier's reasons, may edit only the phase's non-locked files, makes **one
targeted change per attempt**, and the mechanical verifier re-runs. The existing
`healAttempts[]` cap stays (default 3). Each attempt is recorded, so the plan file holds
the version history the source recommends.

**A6. SHIP gate.** `ship.md` refuses to close the issue unless every `auto` criterion
has passing evidence from A4 and every `manual` criterion is either confirmed by the
user or explicitly carried as a follow-up. This closes the long-standing "visual SCs ship
unverified" pattern (June review meta-pattern 4).

**Level for Loop A:** Level 3 with a cap is acceptable, because the answer key is a
locked, executable test. The human stays in the loop at AUDIT (approving the answer key)
and at SHIP (manual criteria).

#### Loop A as built (#314)

Slices 2-5 shipped with these deviations from the sketch above:

- **Schema.** Criteria keep `description` (not `text`). `expect` is a substring, or a
  `/regex/flags` literal; a check passes on exit 0 AND a match. Evidence is
  `{method, passed, ts, command, exitCode, matched, timedOut, durationMs, outputHash, tail,
  commit}` (`outputHash` is the "fingerprint": sha256 of the ANSI-stripped output).
- **"Phase 0" is phase 1 with `testFirst: true`**, because phase numbers start at 1 in the
  schema and in every consumer. Its `files` become `lockedFiles` when `red-check` runs.
- **A2 is configurable.** `workflow.verification.tdd` is `required | preferred | off`,
  default `preferred`: a check that already passes is an error only under `required`;
  under `preferred` it is recorded in the plan's `tddWarnings` and EXECUTE continues. A
  hard default would have blocked every docs-only or refactor issue whose checks
  legitimately pass up front.
- **A3 unlocks are recorded on the plan (`unlocks[]`), not journaled**: a journal line
  would look like a pipeline step to the drop detector. The hook blocks only while the
  issue is `executing` at EXECUTE (a paused issue can be fixed by the user), sees
  Edit/Write/MultiEdit/NotebookEdit but not Bash, and fails open on any error.
- **A4.1 replaces the phase rule in the scripts and in `@tiki/shared`'s
  `deriveCriteriaVerification`.** The desktop checklist still shows a legacy criterion (no
  `kind`, no evidence) with the old phase rule so existing plans look unchanged; any
  criterion with a `kind` or with evidence shows evidence only. Re-running
  `verify-criteria` on an old active plan clears `verified` flags no evidence backs.
- **A6 is enforced twice:** `plan.mjs ship-check` (read-only, called by `ship.md`, whose
  failure branch records `--outcome pause`) and inside `state.mjs ship-finalize` itself, so
  skipping the prose does not skip the gate. Manual criteria are confirmed with
  `plan.mjs verify-manual N SCx --by`; unconfirmed ones are warnings and named as
  follow-ups, not blockers. There is no override flag. Under `tdd: required` the gate also
  wants failing red evidence.
- **AUDIT** is a script check (`plan.mjs audit-check`, also run by `step AUDIT --outcome
  ok` and `plan.mjs audited`). The "more than N manual criteria" rule stays a judgment
  WARN in `audit.md`.
- Not built: A4.2 (judgment verifier), A5 (coach), Loop B.

### Loop B — the framework improves its own commands

Goal: stop fixing the same class of bug under new issue numbers. Every letdown becomes a
row in the answer key, and command-file changes are proposed and measured, not guessed.

**B1. The answer key = framework invariants + eval cases.**
Location: `packages/framework/evals/` (new).

- **Invariants** (checked against any project's `.tiki/` after any turn). Examples:
  - every `activeWork` entry's `pipelineStep` is consistent with its artifacts;
  - every journal `start` for step X is followed by state reaching X;
  - no issue is in `activeWork` while closed on GitHub and its plan is archived;
  - every shipped plan has passing evidence for each `auto` criterion (after Loop A);
  - every RED phase has recorded failing evidence before the first implementation commit.
- **Cases**: a fixture workspace + a scripted scenario + the invariant it must satisfy.
  Seeded from the existing drift fixtures (#302) and from every recurring cluster found
  in the issue audit. New rule: **a bug report about state/sync is not closed until it
  has an eval case.** That is the source's "every letdown is a new row".

**B1 as built:** `scripts/invariants.mjs` holds 15 invariants (step vs plan and journal, audit gate, phase totals, completed entries, parent releases, stale active plans and defs, ghost changelogs, release history, evidence for `auto` criteria, red before green, abandoned criteria never verified, requirements covered). `evals/run-evals.mjs` runs three tiers: the static guard tests, every golden fixture against `evals/golden.json`, and `evals/scenarios/*.json` replayed through the real scripts with GitHub and git injected. Unfixed bugs stay in as `knownFailure` cases. `/tiki:version` and the release-readiness gate run the invariants; `invariants.mjs --record` writes `invariant-violation` findings, which is most of B2 except running it from the `Stop` hook.

**B2. The verifier = a trace auditor, read-only.**
`packages/framework/scripts/audit-trace.mjs` (new): reads `state.json`, `journal.ndjson`, plans,
releases, `git log`, and (optionally, cached) GitHub issue state, evaluates every
invariant, and **appends findings** to `.tiki/insights/findings.ndjson`:

```json
{"ts":"…","invariant":"journal-start-reaches-step","workId":"issue:42","command":"audit",
 "expected":"AUDIT","observed":"PLAN","reason":"journal has audit start at 14:02, state never left PLAN; reconciler healed at 14:09"}
```

It runs on the same `Stop` hook as the reconciler, **before** the reconciler repairs
anything, so the evidence of what was dropped is captured instead of silently healed.
It never edits state, commands or evals. (Today the reconciler hides exactly the signal a
coach would need.)

**B3. The coach = `/tiki:improve`.**
A new command that:

1. reads `findings.ndjson`, groups findings by command and invariant, ranks by frequency;
2. picks the top cluster and writes **one candidate change** to one command file as a
   patch under `.tiki/candidates/<id>/` with `rationale.md`, the targeted findings, and
   the eval cases it expects to fix;
3. runs the eval suite against the candidate (see B4) and records the score next to the
   live version's score;
4. stops and presents the candidate for approval (Level 2).

Permissions are enforced in configuration: the coach's sub-agent definition
(`.claude/agents/tiki-coach.md`) gets write access only under `.tiki/candidates/**`; a
`PreToolUse` hook denies its writes to the evals folder, the trace auditor and the live command files. Promotion of an approved candidate is
a normal git change (a branch and PR against the framework repo), so GitHub stays the
source of truth and the version history is the git history plus
`.tiki/candidates/archive/`.

**B4. Scoring a candidate (the hard part, be honest about cost).** Command files drive an
LLM, so a full replay means running Claude Code against a fixture repo, which costs
tokens and is non-deterministic. Three tiers, cheapest first:

1. **Static evals** (free, deterministic): lint the command text. Every state change is a
   scripted call; frontmatter `allowed-tools` includes Bash wherever a transition is
   called (the #247 bug class); no direct `state.json` writes outside the documented
   exceptions; every `check` path exists. These already exist piecemeal as guard tests;
   consolidate them as the eval suite's first tier.
2. **Scenario evals** (cheap): fixture workspace + scripted shell sequence that simulates
   a command's mechanical steps (calling the shims the way the command says to) and
   asserts invariants. Catches shim/contract bugs, not LLM omissions.
3. **Live replays** (expensive, sampled): run the candidate command headless
   (`claude -p`) in a throwaway fixture repo with `gh` stubbed, N times, and compare the
   invariant pass rate against the live version. Run only for candidates that pass tiers
   1 and 2, with a token budget. This is where "54 claimed improvements, half flat"
   would be caught: the score is measured, not reported.

**B5. Closing the loop through GitHub.** For user projects (not this repo), `/tiki:improve`
can file an issue on the framework repo with the finding cluster and the candidate patch
attached, labelled `eval-case`, after user approval. The framework repo's own `/tiki:yolo`
then treats the eval case as the answer key (Loop A) for that fix.

**Level for Loop B:** Level 2, permanently. Command files are the product's behaviour
for every user; an unattended rewrite loop on them is the "you stop understanding how
your agent works" trap. A Level 1 shortcut stays available ("update the command so this
doesn't happen again") but should also add an eval case.

---

## Part 4 — How this relates to the desync problem

The June review concluded that state is *reported*, not *derived*. Loop A and Loop B are
the same fix applied twice:

- Loop A stops the generator from reporting its own success: checks decide.
- Loop B stops fixes from being reported as working: evals decide, and dropped steps
  become recorded findings instead of being silently healed.

Before adding Loop B's coach, the verifier half (B1 + B2) is worth shipping on its own:
it turns every session into a measurement of which commands drop which steps. That data
is what has been missing each time a desync was "fixed" and came back.

---

## Part 5 — Suggested sequencing

| # | Slice | Depends on | Size | Pays off |
|---|---|---|---|---|
| 1 | B2 trace auditor (findings only, runs before reconciler) | — | M | Immediate visibility into which steps drop |
| 2 | A1 + A4.1 executable criteria + evidence-based `verify-criteria --run` (**done, #314**) | — | M | "Verified" becomes true |
| 3 | A2 RED phase + `red-check` (**done, #314**) | 2 | M | TDD becomes observable |
| 4 | A3 locked answer-key hook (**done, #314**) | 3 | S | Removes test-gaming path |
| 5 | A6 SHIP gate on evidence (**done, #314**) | 2 | S | No unverified ships |
| 6 | B1 eval suite (consolidate guard tests + drift fixtures + invariants) (**done**: `packages/framework/evals/`, 15 invariants, 8 scenarios) | 1 | M | Regression net for command edits |
| 7 | A4.2 judgment verifier sub-agent + A5 coach-style heal | 2 | M | Independent grading for non-mechanical criteria |
| 8 | B3 `/tiki:improve` coach (static + scenario scoring) | 1, 6 | L | Level-2 self-improvement |
| 9 | B4.3 live replay harness | 8 | L | Measured improvement of LLM behaviour |
| 10 | Desktop: evidence view per criterion (**evidence chips done, #314**); Improvements panel for candidates | 2, 8 | M | Approval UX |

Slices 1–5 are worth doing even if Loop B is never built.

---

## Part 6 — Risks and caveats

- **An LLM verifier is still an LLM.** Prefer mechanical checks everywhere; use the
  judgment verifier only for what a script can't decide, and keep it read-only and
  blind to the generator's self-report.
- **Goodhart.** If evals only measure state invariants, the coach will optimise for
  "state looks right". Keep the user's approval (Level 2) and keep the live-replay tier
  measuring end-to-end outcomes (issue actually fixed, tests actually passing).
- **Cost.** Live replays cost real tokens. Budget them and sample.
- **Locked tests can be wrong.** A3 needs a clean escape hatch: the user unlocks, the
  change is journaled, and AUDIT re-runs. Without that, people will disable the hook.
- **Hooks are the only enforcement Claude Code offers.** Instruction-only rules are
  exactly what has failed before; every rule above that matters is backed by a hook, a
  tool restriction, or a script exit code.
- **Source quality.** The source is a sponsored explainer; its framing is sound and
  matches widely used evaluator-optimizer patterns, but its numbers are unverified.

## Part 7 — Open questions

1. Should Loop A's RED phase be mandatory, or opt-in per project via `.tiki/config.json`
   (`tdd: "required" | "preferred" | "off"`)? Docs-only and config-only issues have no
   meaningful failing test.
2. Should findings from user projects flow back to the framework repo automatically (with
   approval), or stay local?
3. Which model tier should the verifier and coach use relative to the generator?
4. Is the desktop the approval surface for candidates, or is `/tiki:improve` in the
   terminal enough?
