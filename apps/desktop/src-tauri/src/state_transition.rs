//! Typed Tauri IPC for state.json mutations.
//!
//! Issue #144: framework command files (execute.md, yolo.md, ship.md, ...)
//! used to instruct Claude to mutate `.tiki/state.json` via long prose
//! "you MUST write this JSON" blocks. That contract was enforced only by
//! prompt obedience — when Claude drifted the schema, the desktop app desynced.
//!
//! This module exposes a single typed Tauri command, `state_transition`,
//! that:
//!
//! 1. Reads `.tiki/state.json` (resilient against atomic-write races).
//! 2. Looks up (or creates) the work entry for `work_id` (e.g. `"issue:42"`,
//!    `"release:v1.2"`).
//! 3. Validates the requested status transition against
//!    [`is_legal_transition`].
//! 4. Applies the new status / pipelineStep / phase / parallelExecution /
//!    parentRelease fields and bumps `lastActivity`.
//! 5. Atomically writes the result back via [`fs_utils::atomic_write`].
//!
//! The matching Node CLI shim lives in
//! `packages/framework/scripts/state.mjs` — it implements the same
//! validation in JavaScript so framework commands invoked via Claude Code's
//! Bash tool (which has no direct Tauri IPC access) can drive the same shape.
//!
//! ## Backward compatibility
//!
//! This command is *additive*. The legacy "Claude writes raw JSON to
//! state.json" path is still fully supported — the lenient serde shims in
//! `state.rs` (`RawIssueContext`, `RawOldPhases`, etc.) continue to absorb
//! drifted formats from older framework versions. Removing those shims is
//! deliberately out of scope (separate issue).

use crate::commands::resolve_tiki_path;
use crate::fs_utils;
use crate::state::{
    IssueContext, IssueRef, ParallelExecution, PhaseProgress, PipelineStep,
    ReleaseContext, ReleaseRef, TikiState, WorkContext, WorkStatus,
};
use serde::Deserialize;
use std::collections::HashMap;

/// Input for a state transition. Marshalled from the frontend (or the CLI
/// shim, which produces the same JSON shape).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransitionInput {
    /// Stable key identifying the work item, e.g. `"issue:42"` or `"release:v1.2"`.
    pub work_id: String,
    /// Target status. Validated against [`is_legal_transition`] when the
    /// entry already exists.
    pub to_status: WorkStatus,
    /// Optional pipeline step to record alongside the status change.
    #[serde(default)]
    pub to_step: Option<PipelineStep>,
    /// Optional phase progress payload (current / total / status).
    #[serde(default)]
    pub phase: Option<PhaseProgress>,
    /// Optional parallel-execution group payload (set when starting a
    /// parallel group, cleared when the group finishes).
    #[serde(default)]
    pub parallel_execution: Option<ParallelExecution>,
    /// If set, attach `parentRelease` to the issue entry (only honored for
    /// `WorkContext::Issue`).
    #[serde(default)]
    pub parent_release: Option<String>,
    /// When creating a NEW issue entry (typical for the GET step), pass the
    /// `IssueRef` here. Ignored for existing entries.
    #[serde(default)]
    pub issue: Option<IssueRef>,
    /// When creating a NEW release entry, pass the `ReleaseRef` here.
    /// Ignored for existing entries.
    #[serde(default)]
    pub release: Option<ReleaseRef>,
    /// Override the .tiki path. Defaults to `<cwd>/.tiki`.
    #[serde(default)]
    pub tiki_path: Option<String>,
    /// Explicit reopen (#305): edges out of `Completed` are legal only when
    /// this is true. Mirrors `state.mjs --reopen` and `REOPEN_FROM` in
    /// transitions.ts.
    #[serde(default)]
    pub reopen: bool,
}

/// Is moving from `from` → `to` a legal status transition?
///
/// The state machine is intentionally permissive: it rejects only the
/// transitions that would clearly corrupt the model. It allows the recovery
/// paths used by `<auto-heal>`, the manual pause/resume flows, re-plan /
/// re-review back-edges and the explicit reopen (#305).
///
/// This is the TABLE only. Edges out of `Completed` additionally need the
/// explicit reopen flag — see [`is_legal_transition_with`].
///
/// Canonical table: `packages/shared/src/types/transitions.ts`. This file
/// mirrors that table and must be kept in sync with the JS shim at
/// `packages/framework/scripts/state.mjs`.
pub fn is_legal_transition(from: &WorkStatus, to: &WorkStatus) -> bool {
    use WorkStatus::*;

    // Same-state transitions are always allowed (idempotent re-write of
    // current status with new metadata, e.g. parallel group updates while
    // status stays "executing").
    if from == to {
        return true;
    }

    match (from, to) {
        // From pending: any forward step or a pause/fail.
        (Pending, Reviewing) | (Pending, Planning) | (Pending, Executing)
        | (Pending, Paused) | (Pending, Failed) => true,

        // From reviewing: continue forward or pause/fail.
        (Reviewing, Planning) | (Reviewing, Executing) | (Reviewing, Paused)
        | (Reviewing, Failed) => true,

        // From planning: into execution, back to review (re-review), or
        // pause/fail.
        (Planning, Reviewing) | (Planning, Executing) | (Planning, Paused)
        | (Planning, Failed) => true,

        // From executing: forward to shipping, back to review/plan (re-plan,
        // #305), back to pending (desktop Reset), or pause/fail.
        // (Executing, Completed) is the short-circuit path that bypasses the
        // SHIP pipeline step.
        (Executing, Pending) | (Executing, Reviewing) | (Executing, Planning) | (Executing, Shipping)
        | (Executing, Paused) | (Executing, Failed) | (Executing, Completed) => true,

        // From shipping: done, paused (SHIP test failure / blocking pre-ship
        // hook, #305) or failed.
        (Shipping, Completed) | (Shipping, Paused) | (Shipping, Failed) => true,

        // From paused: rewind to any earlier active state. This is the
        // "fix and resume" path documented in pause-conditions.
        (Paused, Pending) | (Paused, Reviewing) | (Paused, Planning)
        | (Paused, Executing) | (Paused, Shipping) => true,

        // From failed: any recovery path, including shipping or recording a
        // ship that succeeded after a SHIP failure (#305).
        (Failed, Pending) | (Failed, Reviewing) | (Failed, Planning)
        | (Failed, Executing) | (Failed, Shipping) | (Failed, Completed) => true,

        // From completed: reopen only (needs `reopen`, see is_legal_transition_with).
        (Completed, Pending) => true,

        // Anything not listed is illegal.
        _ => false,
    }
}

/// Statuses whose outgoing edges need the explicit reopen flag (#305).
/// Mirrors `REOPEN_FROM` in transitions.ts.
pub fn requires_reopen(from: &WorkStatus, to: &WorkStatus) -> bool {
    from != to && matches!(from, WorkStatus::Completed) && is_legal_transition(from, to)
}

/// The table plus the reopen gate: an edge out of `Completed` is legal only
/// when `reopen` is true.
pub fn is_legal_transition_with(from: &WorkStatus, to: &WorkStatus, reopen: bool) -> bool {
    if !is_legal_transition(from, to) {
        return false;
    }
    !requires_reopen(from, to) || reopen
}

/// Which statuses each pipeline step may be recorded with (#305). Paused and
/// Failed are legal at every step. Mirrors `STEP_STATUSES` in transitions.ts
/// and state.mjs (the parity test parses the arms below, so keep the explicit
/// `=> true` match instead of `matches!`).
#[allow(clippy::match_like_matches_macro)]
pub fn step_allows_status(step: &PipelineStep, status: &WorkStatus) -> bool {
    use PipelineStep as S;
    use WorkStatus::*;
    match (step, status) {
        (_, Paused) | (_, Failed) => true,
        (S::Get, Pending) => true,
        (S::Review, Reviewing) => true,
        (S::Plan, Planning) => true,
        (S::Audit, Planning) => true,
        (S::Execute, Executing) | (S::Execute, Completed) => true,
        (S::Ship, Shipping) | (S::Ship, Completed) => true,
        _ => false,
    }
}

/// Mutate `state` to apply `input`. Creates a new entry if the work_id is
/// not yet present; otherwise validates the transition is legal before
/// touching the existing entry.
///
/// Returns the human-readable error if validation fails or the work_id is
/// malformed.
pub fn apply_transition(state: &mut TikiState, input: TransitionInput) -> Result<(), String> {
    // Decide whether this is an issue or release based on the work_id prefix.
    let is_issue = input.work_id.starts_with("issue:");
    let is_release = input.work_id.starts_with("release:");
    if !is_issue && !is_release {
        return Err(format!(
            "invalid work_id '{}': must start with 'issue:' or 'release:'",
            input.work_id
        ));
    }

    let now = chrono::Utc::now().to_rfc3339();

    // If the entry exists, check the transition is legal first (table +
    // explicit reopen gate).
    let mut existing_step: Option<PipelineStep> = None;
    if let Some(existing) = state.active_work.get(&input.work_id) {
        let (from, step) = match existing {
            WorkContext::Issue(ctx) => (&ctx.status, &ctx.pipeline_step),
            WorkContext::Release(ctx) => (&ctx.status, &ctx.pipeline_step),
        };
        existing_step = step.clone();
        if !is_legal_transition_with(from, &input.to_status, input.reopen) {
            let why = if requires_reopen(from, &input.to_status) {
                " (reopening finished work needs the explicit reopen flag)"
            } else {
                ""
            };
            return Err(format!(
                "illegal transition for {}: {:?} -> {:?}{}",
                input.work_id, from, input.to_status, why
            ));
        }
    }

    // The resulting step/status pair must agree (#305).
    if let Some(step) = input.to_step.as_ref().or(existing_step.as_ref()) {
        if !step_allows_status(step, &input.to_status) {
            return Err(format!(
                "illegal transition for {}: status {:?} contradicts step {:?}",
                input.work_id, input.to_status, step
            ));
        }
    }

    // Insert or update the entry.
    let existing = state.active_work.remove(&input.work_id);

    let new_entry: WorkContext = if is_issue {
        let mut ctx = match existing {
            Some(WorkContext::Issue(c)) => c,
            Some(WorkContext::Release(_)) => {
                return Err(format!(
                    "work_id '{}' was previously a release, cannot retype as issue",
                    input.work_id
                ));
            }
            None => {
                // Fresh entry — require an IssueRef payload to seed the issue
                // field. This is the GET-step case.
                let issue_ref = input.issue.clone().ok_or_else(|| {
                    format!(
                        "creating new entry {} requires an 'issue' payload",
                        input.work_id
                    )
                })?;
                IssueContext {
                    issue: issue_ref,
                    status: input.to_status.clone(),
                    pipeline_step: input.to_step.clone(),
                    pipeline_history: None,
                    phase: None,
                    parallel_execution: None,
                    created_at: now.clone(),
                    last_activity: Some(now.clone()),
                    audit_passed: None,
                    yolo: None,
                    commit: None,
                    parent_release: input.parent_release.clone(),
                    error: None,
                    extra: Default::default(),
                }
            }
        };

        // Apply the transition to the (possibly fresh) IssueContext.
        ctx.status = input.to_status.clone();
        if input.to_step.is_some() {
            ctx.pipeline_step = input.to_step.clone();
        }
        if input.phase.is_some() {
            ctx.phase = input.phase.clone();
        }
        // Parallel execution: set or clear explicitly via the input. We can't
        // distinguish "no change" from "clear" with Option<...> alone, so the
        // convention is: callers that want to clear pass null in the JSON,
        // which deserializes to `Some(None)` only with a wrapper. For now,
        // we treat a present input as "set"; a separate clear path is the
        // caller's responsibility (write a follow-up transition with no
        // parallel_execution and ctx.parallel_execution stays unless we
        // explicitly clear via the new field). To keep behavior simple:
        // if the new status is Shipping or Completed, clear the field.
        if input.parallel_execution.is_some() {
            ctx.parallel_execution = input.parallel_execution.clone();
        }
        if matches!(input.to_status, WorkStatus::Shipping | WorkStatus::Completed) {
            ctx.parallel_execution = None;
        }
        // Clear stale phase progress on completion so the pipeline timeline and
        // sidebar don't show a leftover "1/N" after the work is done (#220).
        // Mirrors the state.mjs impl.
        if matches!(input.to_status, WorkStatus::Completed) {
            ctx.phase = None;
        }
        // parentRelease: only set if the input explicitly carries one. Never
        // overwrite an existing parent_release with None — preservation is
        // the contract per ship.md.
        if input.parent_release.is_some() {
            ctx.parent_release = input.parent_release.clone();
        }
        ctx.last_activity = Some(now.clone());
        WorkContext::Issue(ctx)
    } else {
        // Release branch.
        let mut ctx = match existing {
            Some(WorkContext::Release(c)) => c,
            Some(WorkContext::Issue(_)) => {
                return Err(format!(
                    "work_id '{}' was previously an issue, cannot retype as release",
                    input.work_id
                ));
            }
            None => {
                let release_ref = input.release.clone().ok_or_else(|| {
                    format!(
                        "creating new entry {} requires a 'release' payload",
                        input.work_id
                    )
                })?;
                ReleaseContext {
                    release: release_ref,
                    status: input.to_status.clone(),
                    pipeline_step: input.to_step.clone(),
                    phase: None,
                    parallel_execution: None,
                    created_at: now.clone(),
                    last_activity: Some(now.clone()),
                    error: None,
                    extra: Default::default(),
                }
            }
        };
        ctx.status = input.to_status.clone();
        if input.to_step.is_some() {
            ctx.pipeline_step = input.to_step.clone();
        }
        ctx.last_activity = Some(now.clone());
        WorkContext::Release(ctx)
    };

    state.active_work.insert(input.work_id.clone(), new_entry);
    Ok(())
}

/// Tauri command: apply a typed state transition and persist it atomically.
///
/// Returns the updated `TikiState` so the frontend can refresh its caches
/// without a separate `get_state` round-trip.
#[tauri::command]
pub fn state_transition(input: TransitionInput) -> Result<TikiState, String> {
    let path = resolve_tiki_path(input.tiki_path.as_deref())?;
    let state_file = path.join("state.json");

    // Same cross-process lock as state.mjs and update_work_status (#311).
    fs_utils::with_state_lock(&path, || {
        // Read the existing state, or initialize a fresh one if missing.
        let mut state = fs_utils::read_json_resilient::<TikiState>(&state_file)?
            .unwrap_or_else(|| TikiState {
                schema_version: 1,
                active_work: HashMap::new(),
                history: None,
                extra: Default::default(),
            });

        apply_transition(&mut state, input)?;

        // Persist atomically so the watcher doesn't see partial JSON.
        fs_utils::write_json(&state_file, &state)?;

        Ok(state)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{IssueContext, IssueRef, PhaseProgress, PhaseProgressStatus};

    fn fresh_state() -> TikiState {
        TikiState {
            schema_version: 1,
            active_work: HashMap::new(),
            history: None,
            extra: Default::default(),
        }
    }

    fn issue_ref(n: u32) -> IssueRef {
        IssueRef {
            number: n,
            title: Some(format!("Issue {}", n)),
            body: None,
            state: None,
            labels: None,
            label_details: None,
            url: None,
            created_at: None,
            updated_at: None,
            extra: Default::default(),
        }
    }

    /// Forge an existing IssueContext in `state` at the requested status. We
    /// can't call `apply_transition` to set up arbitrary fixture states
    /// because the from→to validation would reject some setups, so we insert
    /// the entry directly.
    fn seed_issue(state: &mut TikiState, num: u32, status: WorkStatus, parent: Option<&str>) {
        let ctx = IssueContext {
            issue: issue_ref(num),
            status,
            pipeline_step: None,
            pipeline_history: None,
            phase: None,
            parallel_execution: None,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            last_activity: Some("2026-01-01T00:00:00Z".to_string()),
            audit_passed: None,
            yolo: None,
            commit: None,
            parent_release: parent.map(|s| s.to_string()),
            error: None,
            extra: Default::default(),
        };
        state
            .active_work
            .insert(format!("issue:{}", num), WorkContext::Issue(ctx));
    }

    #[test]
    fn test_legal_transitions() {
        // Each pair must be accepted.
        let legal = [
            (WorkStatus::Pending, WorkStatus::Reviewing),
            (WorkStatus::Reviewing, WorkStatus::Planning),
            (WorkStatus::Planning, WorkStatus::Executing),
            (WorkStatus::Executing, WorkStatus::Shipping),
            (WorkStatus::Shipping, WorkStatus::Completed),
            (WorkStatus::Executing, WorkStatus::Executing), // idempotent
        ];
        for (from, to) in legal {
            assert!(
                is_legal_transition(&from, &to),
                "expected {:?} -> {:?} to be legal",
                from,
                to
            );
        }
    }

    #[test]
    fn test_illegal_transitions() {
        let illegal = [
            (WorkStatus::Completed, WorkStatus::Executing),
            (WorkStatus::Completed, WorkStatus::Reviewing),
            (WorkStatus::Completed, WorkStatus::Failed),
            // Skipping the lifecycle backwards from shipping to pending is
            // disallowed — the recovery path goes through `failed`.
            (WorkStatus::Shipping, WorkStatus::Pending),
            (WorkStatus::Shipping, WorkStatus::Reviewing),
        ];
        for (from, to) in illegal {
            assert!(
                !is_legal_transition(&from, &to),
                "expected {:?} -> {:?} to be illegal",
                from,
                to
            );
        }
    }

    #[test]
    fn test_paused_recovery() {
        // Pausing then resuming back into any active state must work.
        assert!(is_legal_transition(&WorkStatus::Paused, &WorkStatus::Executing));
        assert!(is_legal_transition(&WorkStatus::Paused, &WorkStatus::Planning));
        assert!(is_legal_transition(&WorkStatus::Paused, &WorkStatus::Shipping));
    }

    #[test]
    fn test_failed_recovery() {
        // Failed -> Executing is the retry path. Failed -> Pending is the
        // "start over" path. Failed -> Shipping / Completed record a ship that
        // succeeded after a SHIP failure (#305).
        assert!(is_legal_transition(&WorkStatus::Failed, &WorkStatus::Executing));
        assert!(is_legal_transition(&WorkStatus::Failed, &WorkStatus::Pending));
        assert!(is_legal_transition(&WorkStatus::Failed, &WorkStatus::Shipping));
        assert!(is_legal_transition(&WorkStatus::Failed, &WorkStatus::Completed));
    }

    /// #305 edges: shipping -> paused, re-plan / re-review back-edges.
    #[test]
    fn test_305_new_edges() {
        use WorkStatus::*;
        for (from, to) in [
            (Shipping, Paused),
            (Executing, Pending),
            (Executing, Planning),
            (Executing, Reviewing),
            (Planning, Reviewing),
        ] {
            assert!(is_legal_transition(&from, &to), "{:?} -> {:?}", from, to);
            assert!(is_legal_transition_with(&from, &to, false), "{:?} -> {:?}", from, to);
        }
    }

    /// #305: completed -> pending is a table edge but needs the explicit reopen flag.
    #[test]
    fn test_reopen_requires_flag() {
        assert!(is_legal_transition(&WorkStatus::Completed, &WorkStatus::Pending));
        assert!(!is_legal_transition_with(&WorkStatus::Completed, &WorkStatus::Pending, false));
        assert!(is_legal_transition_with(&WorkStatus::Completed, &WorkStatus::Pending, true));

        let mut state = fresh_state();
        seed_issue(&mut state, 6, WorkStatus::Completed, Some("v1.1"));
        let mk = |reopen: bool| TransitionInput {
            work_id: "issue:6".to_string(),
            to_status: WorkStatus::Pending,
            to_step: Some(PipelineStep::Get),
            phase: None,
            parallel_execution: None,
            parent_release: None,
            issue: None,
            release: None,
            tiki_path: None,
            reopen,
        };
        let err = apply_transition(&mut state, mk(false)).expect_err("needs reopen");
        assert!(err.contains("reopen"), "got: {}", err);
        apply_transition(&mut state, mk(true)).expect("reopen allowed");
        match state.active_work.get("issue:6").unwrap() {
            WorkContext::Issue(c) => {
                assert_eq!(c.status, WorkStatus::Pending);
                assert_eq!(c.parent_release.as_deref(), Some("v1.1"));
            }
            _ => unreachable!(),
        }
    }

    /// #305: the resulting step/status pair is validated.
    #[test]
    fn test_step_status_validation() {
        assert!(step_allows_status(&PipelineStep::Audit, &WorkStatus::Planning));
        assert!(!step_allows_status(&PipelineStep::Audit, &WorkStatus::Executing));
        assert!(step_allows_status(&PipelineStep::Ship, &WorkStatus::Paused));

        let mut state = fresh_state();
        seed_issue(&mut state, 3, WorkStatus::Planning, None);
        let input = TransitionInput {
            work_id: "issue:3".to_string(),
            to_status: WorkStatus::Executing,
            to_step: Some(PipelineStep::Audit),
            phase: None,
            parallel_execution: None,
            parent_release: None,
            issue: None,
            release: None,
            tiki_path: None,
            reopen: false,
        };
        let err = apply_transition(&mut state, input).expect_err("executing + AUDIT contradicts");
        assert!(err.contains("contradicts"), "got: {}", err);
    }

    #[test]
    fn test_executing_to_completed() {
        // Short-circuit path that bypasses the SHIP pipeline step.
        assert!(is_legal_transition(&WorkStatus::Executing, &WorkStatus::Completed));
    }

    #[test]
    fn test_parent_release_preserved() {
        // Seed an issue with parentRelease and ship it. The entry must stay
        // in active_work with status=Completed and parent_release intact.
        let mut state = fresh_state();
        seed_issue(&mut state, 42, WorkStatus::Shipping, Some("v0.3.0"));

        let input = TransitionInput {
            work_id: "issue:42".to_string(),
            to_status: WorkStatus::Completed,
            to_step: Some(PipelineStep::Ship),
            phase: None,
            parallel_execution: None,
            parent_release: None, // do NOT pass one — preservation must come from the existing entry
            issue: None,
            release: None,
            tiki_path: None,
            reopen: false,
        };

        apply_transition(&mut state, input).expect("transition should succeed");
        let entry = state.active_work.get("issue:42").expect("entry preserved");
        match entry {
            WorkContext::Issue(ctx) => {
                assert_eq!(ctx.status, WorkStatus::Completed);
                assert_eq!(ctx.parent_release.as_deref(), Some("v0.3.0"));
                assert_eq!(ctx.pipeline_step, Some(PipelineStep::Ship));
            }
            _ => panic!("entry should remain an Issue"),
        }
    }

    #[test]
    fn test_creates_new_entry() {
        // Empty state + transition for a fresh issue must create the entry
        // from the supplied IssueRef payload.
        let mut state = fresh_state();
        let input = TransitionInput {
            work_id: "issue:99".to_string(),
            to_status: WorkStatus::Pending,
            to_step: Some(PipelineStep::Get),
            phase: None,
            parallel_execution: None,
            parent_release: Some("v0.3.0".to_string()),
            issue: Some(issue_ref(99)),
            release: None,
            tiki_path: None,
            reopen: false,
        };
        apply_transition(&mut state, input).expect("fresh create");
        let entry = state.active_work.get("issue:99").expect("entry created");
        match entry {
            WorkContext::Issue(ctx) => {
                assert_eq!(ctx.issue.number, 99);
                assert_eq!(ctx.status, WorkStatus::Pending);
                assert_eq!(ctx.pipeline_step, Some(PipelineStep::Get));
                assert_eq!(ctx.parent_release.as_deref(), Some("v0.3.0"));
                assert!(ctx.last_activity.is_some());
            }
            _ => panic!("expected an Issue entry"),
        }
    }

    #[test]
    fn test_last_activity_bumped() {
        let mut state = fresh_state();
        seed_issue(&mut state, 7, WorkStatus::Pending, None);
        let original_last = match state.active_work.get("issue:7").unwrap() {
            WorkContext::Issue(c) => c.last_activity.clone(),
            _ => unreachable!(),
        };

        let input = TransitionInput {
            work_id: "issue:7".to_string(),
            to_status: WorkStatus::Reviewing,
            to_step: Some(PipelineStep::Review),
            phase: None,
            parallel_execution: None,
            parent_release: None,
            issue: None,
            release: None,
            tiki_path: None,
            reopen: false,
        };
        apply_transition(&mut state, input).unwrap();
        let new_last = match state.active_work.get("issue:7").unwrap() {
            WorkContext::Issue(c) => c.last_activity.clone(),
            _ => unreachable!(),
        };
        assert_ne!(original_last, new_last, "last_activity should be bumped");
    }

    #[test]
    fn test_phase_progress_set() {
        // Apply a transition that sets phase progress. Verify it's stored.
        let mut state = fresh_state();
        seed_issue(&mut state, 1, WorkStatus::Planning, None);
        let input = TransitionInput {
            work_id: "issue:1".to_string(),
            to_status: WorkStatus::Executing,
            to_step: Some(PipelineStep::Execute),
            phase: Some(PhaseProgress {
                current: 2,
                total: 5,
                status: PhaseProgressStatus::Executing,
                heal_attempts: None,
                extra: Default::default(),
            }),
            parallel_execution: None,
            parent_release: None,
            issue: None,
            release: None,
            tiki_path: None,
            reopen: false,
        };
        apply_transition(&mut state, input).unwrap();
        match state.active_work.get("issue:1").unwrap() {
            WorkContext::Issue(c) => {
                let p = c.phase.as_ref().expect("phase should be set");
                assert_eq!(p.current, 2);
                assert_eq!(p.total, 5);
                assert_eq!(p.status, PhaseProgressStatus::Executing);
            }
            _ => unreachable!(),
        }
    }

    #[test]
    fn test_phase_cleared_on_completed() {
        // Phase progress must be cleared when an issue completes, so the
        // pipeline timeline and sidebar don't show a stale "1/N" after the work
        // is done (#220). Parity with the state.mjs impl.
        let mut state = fresh_state();
        seed_issue(&mut state, 8, WorkStatus::Shipping, Some("v0.7.0"));
        // Force a leftover phase onto the seeded entry.
        if let Some(WorkContext::Issue(ctx)) = state.active_work.get_mut("issue:8") {
            ctx.phase = Some(PhaseProgress {
                current: 1,
                total: 3,
                status: PhaseProgressStatus::Executing,
                heal_attempts: None,
                extra: Default::default(),
            });
        }
        let input = TransitionInput {
            work_id: "issue:8".to_string(),
            to_status: WorkStatus::Completed,
            to_step: Some(PipelineStep::Ship),
            phase: None,
            parallel_execution: None,
            parent_release: None,
            issue: None,
            release: None,
            tiki_path: None,
            reopen: false,
        };
        apply_transition(&mut state, input).expect("ship to completed");
        match state.active_work.get("issue:8").unwrap() {
            WorkContext::Issue(c) => {
                assert!(c.phase.is_none(), "phase must be cleared on completion");
                // parentRelease preservation must still hold (regression guard).
                assert_eq!(c.parent_release.as_deref(), Some("v0.7.0"));
            }
            _ => unreachable!(),
        }
    }

    #[test]
    fn test_rejects_illegal_transition_with_existing_entry() {
        // Seed a Completed entry. Attempt to push it back to Executing — must error.
        let mut state = fresh_state();
        seed_issue(&mut state, 5, WorkStatus::Completed, None);
        let input = TransitionInput {
            work_id: "issue:5".to_string(),
            to_status: WorkStatus::Executing,
            to_step: None,
            phase: None,
            parallel_execution: None,
            parent_release: None,
            issue: None,
            release: None,
            tiki_path: None,
            reopen: false,
        };
        let err = apply_transition(&mut state, input).expect_err("must reject");
        assert!(
            err.contains("illegal transition"),
            "error should mention illegal transition, got: {}",
            err
        );
    }

    #[test]
    fn test_invalid_work_id() {
        let mut state = fresh_state();
        let input = TransitionInput {
            work_id: "garbage:9".to_string(),
            to_status: WorkStatus::Pending,
            to_step: None,
            phase: None,
            parallel_execution: None,
            parent_release: None,
            issue: None,
            release: None,
            tiki_path: None,
            reopen: false,
        };
        let err = apply_transition(&mut state, input).expect_err("must reject");
        assert!(err.contains("invalid work_id"));
    }

    /// Drop the volatile `lastActivity` field (both impls set it to "now") and
    /// any null-valued keys so the two languages' serializations compare equal.
    fn normalize_entry(v: &mut serde_json::Value) {
        if let Some(obj) = v.as_object_mut() {
            obj.remove("lastActivity");
            obj.retain(|_, val| !val.is_null());
        }
    }

    /// Behavioral-parity guard for the transition mutation BODY (#232).
    ///
    /// Consumes the SAME fixtures as the state.mjs CLI test
    /// (packages/framework/__tests__/transition-mutation-parity.test.mjs):
    /// `packages/shared/fixtures/transition-mutations.json`. Each fixture's
    /// `before` state + `transition` is run through `apply_transition`, and the
    /// resulting entry must equal the fixture's `expectedEntry`. If this Rust
    /// impl drifts from the shared expectation (phase-clear-on-completion,
    /// parallelExecution-clear, parentRelease preservation), this test fails;
    /// if the Node impl drifts, the Node test fails. Together they keep the two
    /// mirrors in lockstep beyond just the transition table.
    #[test]
    fn mutation_body_parity_fixtures() {
        let raw =
            include_str!("../../../../packages/shared/fixtures/transition-mutations.json");
        let doc: serde_json::Value = serde_json::from_str(raw).expect("fixtures parse");
        let cases = doc["cases"].as_array().expect("`cases` array");
        assert!(!cases.is_empty(), "expected at least one parity fixture");

        for case in cases {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let work_id = case["workId"].as_str().expect("workId");

            let mut state: TikiState = serde_json::from_value(case["before"].clone())
                .unwrap_or_else(|e| panic!("[{}] before deserialize: {}", name, e));
            let input: TransitionInput = serde_json::from_value(case["transition"].clone())
                .unwrap_or_else(|e| panic!("[{}] transition deserialize: {}", name, e));

            apply_transition(&mut state, input)
                .unwrap_or_else(|e| panic!("[{}] apply_transition: {}", name, e));

            let entry = state
                .active_work
                .get(work_id)
                .unwrap_or_else(|| panic!("[{}] entry {} missing after transition", name, work_id));
            let mut actual = serde_json::to_value(entry).expect("serialize entry");
            let mut expected = case["expectedEntry"].clone();
            normalize_entry(&mut actual);
            normalize_entry(&mut expected);

            assert_eq!(actual, expected, "mutation-body parity drift in case '{}'", name);
        }
    }

    fn input(json: serde_json::Value) -> TransitionInput {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn a_release_is_created_moved_and_kept_apart_from_issues() {
        let mut state = fresh_state();
        let create = serde_json::json!({
            "workId": "release:v1", "toStatus": "executing", "toStep": "EXECUTE",
            "release": { "version": "v1", "issues": [1] }
        });
        let mut without = create.clone();
        without.as_object_mut().unwrap().remove("release");
        assert!(apply_transition(&mut state, input(without)).unwrap_err().contains("requires a 'release' payload"));
        apply_transition(&mut state, input(create)).unwrap();
        let ship = serde_json::json!({ "workId": "release:v1", "toStatus": "shipping", "toStep": "SHIP" });
        apply_transition(&mut state, input(ship)).unwrap();
        let Some(WorkContext::Release(release)) = state.active_work.get("release:v1").cloned() else { panic!() };
        assert_eq!((&release.status, &release.pipeline_step), (&WorkStatus::Shipping, &Some(PipelineStep::Ship)));

        // Entries filed under the wrong kind of key are not turned into the other kind.
        seed_issue(&mut state, 1, WorkStatus::Shipping, None);
        let issue = state.active_work.remove("issue:1").unwrap();
        state.active_work.insert("release:v2".into(), issue);
        state.active_work.insert("issue:2".into(), WorkContext::Release(release));
        for (id, why) in [("release:v2", "cannot retype as release"), ("issue:2", "cannot retype as issue")] {
            let err = apply_transition(&mut state, input(serde_json::json!({ "workId": id, "toStatus": "completed", "toStep": "SHIP" })));
            assert!(err.unwrap_err().contains(why));
        }
    }

    #[test]
    fn parallel_work_is_recorded_while_executing_and_cleared_on_ship() {
        let mut state = fresh_state();
        seed_issue(&mut state, 1, WorkStatus::Executing, None);
        let group = serde_json::json!({ "groupId": "g", "phases": [1, 2], "startedAt": "2026-01-01T00:00:00Z", "currentGroup": [1, 2], "completedInGroup": [], "totalInGroup": 2 });
        let parallel_of = |state: &TikiState| match &state.active_work["issue:1"] {
            WorkContext::Issue(c) => c.parallel_execution.is_some(),
            WorkContext::Release(_) => unreachable!(),
        };
        apply_transition(&mut state, input(serde_json::json!({ "workId": "issue:1", "toStatus": "executing", "parallelExecution": group }))).unwrap();
        assert!(parallel_of(&state));
        apply_transition(&mut state, input(serde_json::json!({ "workId": "issue:1", "toStatus": "shipping" }))).unwrap();
        assert!(!parallel_of(&state));
    }

    #[test]
    fn the_command_creates_the_file_and_a_refused_move_leaves_it_alone() {
        let dir = crate::test_support::TempDir::new("transition");
        let call = |status: &str| {
            state_transition(input(serde_json::json!({
                "workId": "issue:5", "toStatus": status, "issue": { "number": 5 }, "tikiPath": dir.arg()
            })))
        };
        assert_eq!(call("executing").unwrap().active_work.len(), 1);
        call("shipping").unwrap();
        let before = dir.read("state.json");
        assert!(before.contains("\"shipping\""));
        assert!(call("pending").unwrap_err().contains("illegal transition"));
        assert_eq!(dir.read("state.json"), before);
    }

    #[test]
    fn a_release_paused_without_a_step_keeps_its_step() {
        let mut state = fresh_state();
        let create = serde_json::json!({
            "workId": "release:v1", "toStatus": "executing", "toStep": "EXECUTE",
            "release": { "version": "v1", "issues": [] }
        });
        apply_transition(&mut state, input(create)).unwrap();
        apply_transition(&mut state, input(serde_json::json!({ "workId": "release:v1", "toStatus": "paused" }))).unwrap();
        let entry = serde_json::to_value(&state.active_work["release:v1"]).unwrap();
        assert_eq!((&entry["status"], &entry["pipelineStep"]), (&"paused".into(), &"EXECUTE".into()));
    }

    #[test]
    fn a_new_issue_needs_its_details() {
        let plan = serde_json::json!({ "workId": "issue:8", "toStatus": "planning", "toStep": "PLAN" });
        let err = apply_transition(&mut fresh_state(), input(plan)).unwrap_err();
        assert!(err.contains("requires an 'issue' payload"), "{err}");
    }
}
