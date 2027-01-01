# Tiki eval suite

The answer key for "does the framework keep state honest" ([docs/SELF-IMPROVEMENT.md](../../../docs/SELF-IMPROVEMENT.md), Loop B, slice B1).

```
pnpm evals                                   # all tiers
node packages/framework/evals/run-evals.mjs --tier golden,scenario
node packages/framework/evals/run-evals.mjs --only desktop-reset-holds
node .claude/tiki/scripts/invariants.mjs     # check a live project's .tiki (read-only)
```

## Three tiers

| Tier | What it runs | Where |
|---|---|---|
| static | The guard tests that lint command files and contracts, scored as one | `STATIC_GUARDS` in `run-evals.mjs` |
| golden | Every golden fixture workspace against the invariants; `golden.json` lists the invariants each one must violate (the drift fixtures), every other one must hold | `packages/shared/fixtures/tiki-workspaces/`, `__tests__/fixtures/` |
| scenario | A fixture driven through the real scripts, then invariants and expected state | `scenarios/*.json` |

The invariants live in [`scripts/invariants.mjs`](../scripts/invariants.mjs), so they ship with the framework: `/tiki:version` and the release-readiness gate run them too.

## Rules

- **A state or sync bug is not closed until it has a scenario here.** The scenario's `issue` names the bug it pins.
- **A bug that is not fixed yet** gets its scenario anyway, with `"knownFailure": "#N"`. It is reported and does not fail the run; once it passes, the run fails until the marker is removed, so the fix and the marker removal land together.
- **Every invariant must be able to fail.** `__tests__/evals.test.mjs` mutates a clean fixture for each invariant and asserts exactly that invariant fires. A new invariant needs a new mutation there.

## Writing a scenario

```json
{
  "id": "file-name-without-json",
  "issue": "#123",
  "description": "What went wrong, and what must hold now.",
  "fixture": "mid-execute",
  "steps": [
    { "cli": "state.mjs", "args": ["step", "issue:42", "SHIP"] },
    { "cli": "state.mjs", "args": ["step", "issue:42", "AUDIT", "--outcome", "ok"], "exit": 1 },
    { "desktop": "reset", "workId": "issue:42" },
    { "reconcile": { "githubClosed": [42], "tags": ["v1.2.0"] } }
  ],
  "expect": {
    "violations": [],
    "state": [{ "path": ["activeWork", "issue:42", "status"], "equals": "shipping" }],
    "files": ["plans/issue-42.json"],
    "noFiles": ["plans/archive/issue-42.json"]
  }
}
```

- `cli` runs a framework script with `--tiki-path` pointed at a temp copy of the fixture; `exit` defaults to 0.
- `reconcile` runs the reconciler in-process. GitHub and git are injected (`githubClosed`, `tags`), so evals never touch the network.
- `reconcile` with `"stateWriteFails": true` makes the replacement of `state.json` fail during that pass.
- `{ "unremovableLock": true }` leaves a stale `state.json.lock` that cannot be deleted.
- `desktop` mirrors the desktop's writes (`pause`, `reset`, `remove`) from `apply_work_action` in `apps/desktop/src-tauri/src/commands.rs`. Keep the two in step.
