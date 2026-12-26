use crate::fs_utils::{self, BackupInfo};
use crate::state::{
    DiagnosticsReport, History, LegacyArtifacts, ReleaseCheck, RemovedRecord, StaleActivePlan,
    TikiPlan, TikiRelease, TikiReleaseStatus, TikiState, UnverifiedCriterion, WorkContext,
    WorkStatus, WorkflowFinding, WorkflowFindings,
};
use crate::state_transition::is_legal_transition_with;
use crate::state_load::{parse_state_value, LoadedState};
use crate::watcher;
use include_dir::{include_dir, Dir};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

/// Framework command files embedded at compile time. The bundled framework
/// version always matches the desktop binary (kept in sync by version-bump.mjs),
/// so a single binary contains everything needed to install or refresh a
/// project's `.claude/commands/tiki/` directory offline.
static FRAMEWORK_COMMANDS: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../../../packages/framework/commands");

/// Framework scripts embedded at compile time (state.mjs / reconcile-state.mjs /
/// mark-audited.mjs / run-hook.mjs). Installed into `<project>/.claude/tiki/scripts/`
/// so command bodies and the reconciler hook can run them in any project, not just
/// the monorepo (#251 / epic #244).
static FRAMEWORK_SCRIPTS: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../../../packages/framework/scripts");

/// Action to apply to a work item via `update_work_status`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkAction {
    Pause,
    Reset,
    Remove,
}

/// Metadata for a research doc parsed from its YAML front-matter.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResearchDocMeta {
    pub filename: String,
    pub topic: String,
    pub tags: Vec<String>,
    pub issues: Vec<u32>,
    pub created: String,
}

/// How long a Remove tombstone is kept. Evidence older than 14 days never
/// bootstraps anyway (reconcile-state.mjs BOOTSTRAP_RECENCY_MS), so 30 days is
/// a safe margin. Mirrors TOMBSTONE_TTL_MS in state.mjs.
const TOMBSTONE_TTL_DAYS: i64 = 30;

/// Record that `work_id` was removed by hand at `now` (#311). The reconciler
/// will not bootstrap the entry back from a plan or journal line older than
/// this. One tombstone per work id (newest wins); expired ones are pruned.
/// Mirrors `addRemovalTombstone` in state.mjs.
pub(crate) fn add_removal_tombstone(state: &mut TikiState, work_id: &str, now: &str) {
    let history = state.history.get_or_insert_with(|| History {
        last_completed_issue: None,
        last_completed_release: None,
        recent_issues: None,
        recent_releases: None,
        removed: None,
        extra: Default::default(),
    });
    let now_ts = chrono::DateTime::parse_from_rfc3339(now).ok();
    let mut list = history.removed.take().unwrap_or_default();
    list.retain(|r| {
        if r.work_id == work_id {
            return false;
        }
        match (now_ts, chrono::DateTime::parse_from_rfc3339(&r.removed_at).ok()) {
            (Some(n), Some(t)) => (n - t).num_days() <= TOMBSTONE_TTL_DAYS,
            _ => true,
        }
    });
    list.push(RemovedRecord {
        work_id: work_id.to_string(),
        removed_at: now.to_string(),
        extra: Default::default(),
    });
    history.removed = Some(list);
}

/// Apply a sidebar quick action to an in-memory state (#311).
///
/// Pause and Reset go through the canonical transition table
/// (`state_transition::is_legal_transition`): Pause moves to `paused`, Reset to
/// `pending` (and the step back to GET, the only step `pending` is legal at),
/// and a move the table forbids (Pause from `completed`, Reset from
/// `shipping`, ...) is refused with an error instead of written. Release
/// entries can only be removed. Remove drops the entry and leaves a tombstone.
/// Every field this code does not touch is carried through unchanged, known
/// or not (see the `extra` maps in state.rs).
pub(crate) fn apply_work_action(
    state: &mut TikiState,
    work_id: &str,
    action: &WorkAction,
    now: &str,
) -> Result<(), String> {
    match action {
        WorkAction::Remove => {
            if state.active_work.remove(work_id).is_none() {
                return Err(format!("work item {} not found", work_id));
            }
            add_removal_tombstone(state, work_id, now);
            Ok(())
        }
        WorkAction::Pause | WorkAction::Reset => {
            let entry = state
                .active_work
                .get_mut(work_id)
                .ok_or_else(|| format!("work item {} not found", work_id))?;
            let ctx = match entry {
                WorkContext::Issue(ctx) => ctx,
                WorkContext::Release(_) => {
                    return Err("cannot pause or reset a release entry".to_string());
                }
            };
            let target = match action {
                WorkAction::Pause => WorkStatus::Paused,
                _ => WorkStatus::Pending,
            };
            // Never reopen: a completed entry stays completed from the sidebar
            // (reopen is an explicit framework action, #305).
            if !is_legal_transition_with(&ctx.status, &target, false) {
                return Err(format!(
                    "illegal transition for {}: {:?} -> {:?}",
                    work_id, ctx.status, target
                ));
            }
            ctx.status = target;
            if matches!(action, WorkAction::Reset) {
                // Back to the start: step GET (step/status table, #305), no phase
                // in flight, no parallel group, no failure.
                ctx.pipeline_step = Some(crate::state::PipelineStep::Get);
                ctx.phase = None;
                ctx.parallel_execution = None;
                ctx.error = None;
            }
            ctx.last_activity = Some(now.to_string());
            Ok(())
        }
    }
}

/// Locked read-modify-write of one work entry under `<tiki_path>/state.json.lock`.
pub(crate) fn update_work_status_at(
    tiki_path: &Path,
    work_id: &str,
    action: WorkAction,
) -> Result<(), String> {
    let state_file = tiki_path.join("state.json");
    fs_utils::with_state_lock(tiki_path, || {
        let mut state = fs_utils::read_json_resilient::<TikiState>(&state_file)?
            .ok_or_else(|| "state.json not found".to_string())?;
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        apply_work_action(&mut state, work_id, &action, &now)?;
        let content = serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?;
        fs_utils::atomic_write(&state_file, &content)
    })
}

/// Sidebar quick actions on a work entry: pause it, reset it to pending, or
/// remove it from `activeWork`. This is the desktop's only state.json writer
/// for work entries: it holds the same lock as state.mjs, checks the transition
/// table, keeps fields it does not know, and tombstones removals (#311).
#[tauri::command]
pub fn update_work_status(
    work_id: String,
    action: WorkAction,
    tiki_path: Option<String>,
) -> Result<(), String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;
    update_work_status_at(&path, &work_id, action)
}

/// Compare two version strings by semver segments numerically.
fn cmp_semver(a: &str, b: &str) -> Ordering {
    let parse = |v: &str| -> Vec<u64> {
        v.trim_start_matches('v')
            .split('.')
            .map(|s| s.parse::<u64>().unwrap_or(0))
            .collect()
    };
    let pa = parse(a);
    let pb = parse(b);
    for i in 0..3 {
        let sa = pa.get(i).copied().unwrap_or(0);
        let sb = pb.get(i).copied().unwrap_or(0);
        match sa.cmp(&sb) {
            Ordering::Equal => continue,
            other => return other,
        }
    }
    Ordering::Equal
}

/// Read and return the current Tiki state.
///
/// Uses `fs_utils::read_json_resilient` to absorb transient races against
/// atomic writes by the framework (state.json is rewritten on every pipeline
/// transition, and the watcher fires reads during the rename window).
///
/// `activeWork` is parsed one entry at a time (`state_load`, #309): an entry
/// that doesn't parse is returned in `invalidWork` for an error card instead
/// of failing the whole file and hiding every other entry.
#[tauri::command]
pub fn get_state(tiki_path: Option<String>) -> Result<Option<LoadedState>, String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;

    let state_file = path.join("state.json");
    match fs_utils::read_json_resilient::<serde_json::Value>(&state_file)? {
        Some(value) => parse_state_value(value).map(Some),
        None => Ok(None),
    }
}

/// Read and return a plan for a specific issue.
///
/// Uses the same resilient read as `get_state` since plan files are rewritten
/// between phases by `/tiki:execute` and reads can race those writes.
///
/// Falls back to `plans/archive/issue-N.json` when the active plan is absent
/// (#266): once an issue ships, `ship.md` moves its plan into `archive/`, so a
/// lookup that only checked `plans/` returned `None` and the dependency-graph
/// node panel's success-criteria checklist (#257) went empty for completed
/// issues. The archived plan retains `phases[].status` + `successCriteria` +
/// `coverageMatrix`, so the checklist renders all-verified with no UI change.
/// Active plan wins when both exist (the live one is authoritative). Same
/// "look in archive too" pattern as `load_tiki_releases` `include_archived`
/// (#255/#258) and `read_release_changelog`.
#[tauri::command]
pub fn get_plan(issue_number: u32, tiki_path: Option<String>) -> Result<Option<TikiPlan>, String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;

    let plans_dir = path.join("plans");
    let plan_file = plans_dir.join(format!("issue-{}.json", issue_number));
    if let Some(plan) = fs_utils::read_json_resilient::<TikiPlan>(&plan_file)? {
        return Ok(Some(plan));
    }

    let archived_file = plans_dir
        .join("archive")
        .join(format!("issue-{}.json", issue_number));
    fs_utils::read_json_resilient::<TikiPlan>(&archived_file)
}

/// Save a plan to `.tiki/plans/issue-N.json` via atomic write.
///
/// Accepts the plan as `serde_json::Value` rather than the typed `TikiPlan`
/// struct because the frontend sends camelCase JSON and we just want to
/// pass it through. This avoids type-name mismatch issues with the lenient
/// serde deserializers used on the read side.
#[tauri::command]
pub fn save_plan(
    issue_number: u32,
    plan: serde_json::Value,
    tiki_path: Option<String>,
) -> Result<(), String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;
    let plans_dir = path.join("plans");
    std::fs::create_dir_all(&plans_dir)
        .map_err(|e| format!("Failed to create plans directory: {}", e))?;
    let plan_file = plans_dir.join(format!("issue-{}.json", issue_number));
    let content = serde_json::to_string_pretty(&plan)
        .map_err(|e| format!("Failed to serialize plan: {}", e))?;
    fs_utils::atomic_write(&plan_file, &content)
}

/// Open a native folder picker dialog and return the selected path
#[tauri::command]
pub fn select_project_directory(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let folder = app
        .dialog()
        .file()
        .set_title("Select Project Directory")
        .blocking_pick_folder();

    match folder {
        Some(path) => Ok(Some(path.to_string())),
        None => Ok(None),
    }
}

/// Check if the given path contains a .tiki folder (is a valid Tiki project)
#[tauri::command]
pub fn validate_tiki_directory(path: String) -> Result<bool, String> {
    let project_path = PathBuf::from(&path);
    let tiki_path = project_path.join(".tiki");
    Ok(tiki_path.exists() && tiki_path.is_dir())
}

/// Switch the file watcher to a new project directory.
///
/// The old project's watcher is ALWAYS stopped first, even when the new folder
/// has no `.tiki` yet (#309): previously that case returned an error before
/// switching, the frontend swallowed it, and the old project's watcher kept
/// feeding events for the wrong project. A folder without `.tiki` is fine; the
/// watcher waits for it to appear. Only a path that isn't a directory at all is
/// an error, and even then the old watcher has been stopped.
#[tauri::command]
pub fn switch_project(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let project_path = PathBuf::from(&path);
    let is_dir = project_path.is_dir();

    watcher::switch_watch_path(app, project_path)?;

    if !is_dir {
        return Err(format!("Project folder not found: {}", path));
    }
    log::info!("Switched to project: {}", path);
    Ok(())
}

/// Load all Tiki releases from .tiki/releases/.
///
/// `include_archived` (default false) controls whether `releases/archive/*.json` is also
/// scanned. Since #255 the sidebar passes true so SHIPPED releases stay visible and carry
/// the location-derived `archived` flag (gated/styled as completed rather than hidden — this
/// superseded #142's hide-on-ship behavior); the watcher reload (#258) and the Dependency
/// Graph likewise pass true so every consumer sees the full historical view consistently.
#[tauri::command]
pub fn load_tiki_releases(
    tiki_path: Option<String>,
    include_archived: Option<bool>,
) -> Result<Vec<TikiRelease>, String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;

    let releases_dir = path.join("releases");

    if !releases_dir.exists() {
        return Ok(Vec::new());
    }

    let mut releases = Vec::new();
    read_release_dir(&releases_dir, &mut releases, false);

    if include_archived.unwrap_or(false) {
        let archive_dir = releases_dir.join("archive");
        if archive_dir.exists() {
            read_release_dir(&archive_dir, &mut releases, true);
        }
    }

    // Sort by version (descending, semver-aware)
    releases.sort_by(|a, b| cmp_semver(&b.version, &a.version));

    // Parity check: warn (don't fail) if changelog count outruns JSON count, so
    // missing release records surface in logs instead of going unnoticed for
    // months. Considers both top-level and archive/ so the count is honest
    // regardless of where shipped JSONs live.
    check_release_json_parity(&releases_dir);

    Ok(releases)
}

/// Scan a releases directory for `v*-changelog.md` and `v*.json` filenames and
/// emit a warn log if any changelog lacks a matching JSON in either the
/// top-level directory or `archive/`. Pure observability — does not alter
/// `load_tiki_releases`'s return value.
fn check_release_json_parity(releases_dir: &Path) {
    use std::collections::HashSet;

    let mut changelog_versions: HashSet<String> = HashSet::new();
    let mut json_versions: HashSet<String> = HashSet::new();

    if let Ok(entries) = std::fs::read_dir(releases_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if let Some(v) = name_str.strip_suffix("-changelog.md") {
                changelog_versions.insert(v.to_string());
            } else if let Some(v) = name_str.strip_suffix(".json") {
                json_versions.insert(v.to_string());
            }
        }
    }

    let archive_dir = releases_dir.join("archive");
    if archive_dir.exists() {
        if let Ok(entries) = std::fs::read_dir(&archive_dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                if let Some(v) = name_str.strip_suffix(".json") {
                    json_versions.insert(v.to_string());
                }
            }
        }
    }

    let mut missing: Vec<String> = changelog_versions
        .difference(&json_versions)
        .cloned()
        .collect();
    missing.sort();

    if !missing.is_empty() {
        log::warn!(
            "release JSON gap in {:?}: {} changelog(s) without matching JSON: {:?}",
            releases_dir,
            missing.len(),
            missing
        );
    }
}

/// Read `*.json` files from a single releases directory and parse each into a
/// `TikiRelease`, pushing successful parses onto `out`. Parse failures are logged
/// at warn level; the function does not abort on a single bad file. Symlinks and
/// non-JSON entries are skipped. The `archive/` subdirectory itself is skipped
/// when scanning the top-level `releases/` directory (it's traversed separately
/// only when `include_archived` is true).
///
/// `archived` is stamped onto every record read from `dir` — pass `true` for the
/// `archive/` subdirectory so completed releases carry the derived completed-signal
/// (the JSON's own `status` is unreliable; see `TikiRelease::archived`).
fn read_release_dir(dir: &Path, out: &mut Vec<TikiRelease>, archived: bool) {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) => {
            log::warn!("Failed to read releases dir {:?}: {}", dir, e);
            return;
        }
    };

    for entry in entries.flatten() {
        let file_path = entry.path();
        if !file_path.extension().map_or(false, |ext| ext == "json") {
            continue;
        }
        let content = match std::fs::read_to_string(&file_path) {
            Ok(c) => c,
            Err(e) => {
                log::warn!("Failed to read release file {:?}: {}", file_path, e);
                continue;
            }
        };
        match serde_json::from_str::<TikiRelease>(&content) {
            Ok(mut release) => {
                release.archived = archived;
                out.push(release);
            }
            Err(e) => {
                log::warn!("Failed to parse release file {:?}: {}", file_path, e);
            }
        }
    }
}

/// File name of a release definition (special characters replaced).
fn release_file_name(version: &str) -> String {
    let safe = version.replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|'], "_");
    format!("{}.json", safe)
}

/// A version as the framework compares it: "v1.3" and "1.3" are one release
/// (`findReleaseDefFile` in state.mjs). Letter case is ignored too, because
/// Windows and macOS would use the same file.
fn release_key(version: &str) -> String {
    let lower = version.to_lowercase();
    lower.strip_prefix('v').unwrap_or(&lower).to_string()
}

/// The definition file of a release: live before archived, and the exact name
/// before one that differs in case or the "v". A folder that cannot be read is an
/// error: taking it for empty could overwrite a release in it.
fn find_release_file(releases_dir: &Path, version: &str) -> Result<Option<PathBuf>, String> {
    let exact = release_file_name(version);
    let key = release_key(&exact);
    for dir in [releases_dir.to_path_buf(), releases_dir.join("archive")] {
        let unreadable = |e: std::io::Error| format!("could not read {:?}: {}", dir, e);
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(unreadable(e)),
        };
        let mut same = Vec::new();
        for entry in entries {
            let name = entry.map_err(unreadable)?.file_name().to_string_lossy().to_string();
            if release_key(&name) == key {
                same.push(name);
            }
        }
        same.sort_by_key(|name| *name != exact);
        if let Some(name) = same.first() {
            return Ok(Some(dir.join(name)));
        }
    }
    Ok(None)
}

/// Create or edit a Tiki release. `old_version` is the version being edited,
/// `None` for a new release.
///
/// Checked here, under the state lock, because the frontend's list can be stale:
/// - a new or changed version must be free, live and archived (`release_key`);
/// - an edited release must still exist;
/// - a release keeps its version once it has shipped (its changelog, history and
///   tag use it) and while it is being worked on (state.json refers to it).
///
/// An edit stays in the same folder and keeps fields the desktop does not know,
/// such as `completedAt` and `shipped`.
#[tauri::command]
pub fn save_tiki_release(
    release: TikiRelease,
    old_version: Option<String>,
    tiki_path: Option<String>,
) -> Result<(), String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;
    let releases_dir = path.join("releases");
    std::fs::create_dir_all(&releases_dir).map_err(|e| e.to_string())?;

    fs_utils::with_state_lock(&path, || {
        let old_file = match old_version.as_deref() {
            Some(old) => Some(
                find_release_file(&releases_dir, old)?
                    .ok_or_else(|| format!("release {} no longer exists", old))?,
            ),
            None => None,
        };

        let mut file_path = releases_dir.join(release_file_name(&release.version));
        if old_version.as_deref() == Some(release.version.as_str()) {
            file_path = old_file.clone().unwrap_or(file_path);
        } else {
            if let Some(taken) = find_release_file(&releases_dir, &release.version)? {
                let name = taken.file_stem().unwrap_or_default().to_string_lossy();
                return Err(format!("release {} already exists", name));
            }
            if let (Some(old), Some(old_file)) = (&old_version, &old_file) {
                if old_file.parent() != Some(releases_dir.as_path()) {
                    return Err(format!("{} has shipped, so its version cannot change", old));
                }
                if release_is_tracked(&path, old)? {
                    return Err(format!(
                        "{} is being worked on, so its version cannot change",
                        old
                    ));
                }
            }
        }

        let mut content = match &old_file {
            Some(file) => fs_utils::read_json_resilient::<serde_json::Map<String, serde_json::Value>>(file)?
                .ok_or_else(|| format!("release {} no longer exists", release.version))?,
            None => serde_json::Map::new(),
        };
        if let serde_json::Value::Object(edited) =
            serde_json::to_value(&release).map_err(|e| e.to_string())?
        {
            content.extend(edited);
        }
        let content = serde_json::to_string_pretty(&content).map_err(|e| e.to_string())?;
        fs_utils::atomic_write(&file_path, &content)?;

        if let Some(old_file) = old_file.filter(|old| *old != file_path) {
            if let Err(e) = std::fs::remove_file(&old_file) {
                // Undo, so one release never ends up under two versions.
                let _ = std::fs::remove_file(&file_path);
                return Err(format!("could not remove {:?}: {}", old_file, e));
            }
        }
        log::info!("Saved release {} to {:?}", release.version, file_path);
        Ok(())
    })
}

/// True when state.json has active work for the release, or for an issue of it.
fn release_is_tracked(tiki_path: &Path, version: &str) -> Result<bool, String> {
    let state = fs_utils::read_json_resilient::<serde_json::Value>(&tiki_path.join("state.json"))?;
    let Some(work) = state.as_ref().and_then(|s| s["activeWork"].as_object()) else {
        return Ok(false);
    };
    let key = release_key(version);
    let is_it = |v: &str| release_key(v) == key;
    Ok(work.iter().any(|(id, w)| {
        id.strip_prefix("release:").is_some_and(is_it) || w["parentRelease"].as_str().is_some_and(is_it)
    }))
}

/// Read a release's changelog markdown (`{version}-changelog.md`) from
/// `.tiki/releases/`, falling back to `releases/archive/`.
///
/// Returns `Ok(None)` when neither file exists — older releases legitimately have
/// no changelog, so absence is not an error. The local file is preferred over the
/// GitHub release body because it is instant/offline and present immediately after
/// ship (it survives the archive->CI-publish gap, and the GitHub body is generated
/// from it anyway).
#[tauri::command]
pub fn read_release_changelog(
    version: String,
    tiki_path: Option<String>,
) -> Result<Option<String>, String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;

    let releases_dir = path.join("releases");
    // Sanitize identically to save_tiki_release so the filename matches on disk.
    let safe_version = version.replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|'], "_");
    let file_name = format!("{}-changelog.md", safe_version);

    for candidate in [
        releases_dir.join(&file_name),
        releases_dir.join("archive").join(&file_name),
    ] {
        if candidate.exists() {
            return std::fs::read_to_string(&candidate)
                .map(Some)
                .map_err(|e| format!("Failed to read changelog {:?}: {}", candidate, e));
        }
    }

    Ok(None)
}

/// Delete a Tiki release file, under the lock `save_tiki_release` takes: a delete
/// in the middle of a save would let the save bring the release back.
#[tauri::command]
pub fn delete_tiki_release(version: String, tiki_path: Option<String>) -> Result<(), String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;

    let releases_dir = path.join("releases");
    let file_path = releases_dir.join(release_file_name(&version));

    fs_utils::with_state_lock(&path, || {
        if file_path.exists() {
            std::fs::remove_file(&file_path).map_err(|e| e.to_string())?;
            log::info!("Deleted release {} from {:?}", version, file_path);
        }
        Ok(())
    })
}

/// List all research docs in `.tiki/research/` with metadata parsed from their
/// YAML front-matter. Returns an empty Vec if the directory doesn't exist —
/// research is an optional Tiki feature.
///
/// Uses a simple line-based YAML parser rather than pulling in `serde_yaml`
/// because the front-matter shape is fixed and tiny.
#[tauri::command]
pub fn list_research_docs(tiki_path: Option<String>) -> Result<Vec<ResearchDocMeta>, String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;
    let research_dir = path.join("research");

    if !research_dir.exists() {
        return Ok(Vec::new());
    }

    let mut docs = Vec::new();
    let entries = std::fs::read_dir(&research_dir).map_err(|e| e.to_string())?;

    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let file_path = entry.path();

        if !file_path.extension().map_or(false, |ext| ext == "md") {
            continue;
        }

        let filename = match file_path.file_name() {
            Some(n) => n.to_string_lossy().to_string(),
            None => continue,
        };

        let content = match std::fs::read_to_string(&file_path) {
            Ok(c) => c,
            Err(e) => {
                log::warn!("Failed to read research doc {:?}: {}", file_path, e);
                continue;
            }
        };

        match parse_research_front_matter(&filename, &content) {
            Some(meta) => docs.push(meta),
            None => {
                log::warn!("Skipping research doc with no front-matter: {}", filename);
            }
        }
    }

    // Sort by created descending (ISO 8601 strings sort chronologically).
    docs.sort_by(|a, b| b.created.cmp(&a.created));

    Ok(docs)
}

/// Read the raw contents of a single research doc.
///
/// Validates the filename to prevent path traversal: must end in `.md` and
/// must not contain path separators or parent-dir components.
#[tauri::command]
pub fn read_research_doc(
    filename: String,
    tiki_path: Option<String>,
) -> Result<String, String> {
    if !filename.ends_with(".md")
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains("..")
    {
        return Err("invalid filename".to_string());
    }

    let path = resolve_tiki_path(tiki_path.as_deref())?;
    let file_path = path.join("research").join(&filename);

    if !file_path.exists() {
        return Err("file not found".to_string());
    }

    std::fs::read_to_string(&file_path).map_err(|e| e.to_string())
}

/// Parse the YAML front-matter from a research doc. Returns None if the file
/// has no front-matter block. Missing fields are filled with sensible defaults
/// and a warning is logged.
fn parse_research_front_matter(filename: &str, content: &str) -> Option<ResearchDocMeta> {
    let mut lines = content.lines();

    // First non-empty content must be the opening `---`.
    let opener = lines.next()?;
    if opener.trim() != "---" {
        return None;
    }

    let mut topic: Option<String> = None;
    let mut created: Option<String> = None;
    let mut tags: Vec<String> = Vec::new();
    let mut issues: Vec<u32> = Vec::new();
    let mut found_close = false;

    for line in lines {
        let trimmed = line.trim();
        if trimmed == "---" {
            found_close = true;
            break;
        }
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }

        let (key, value) = match trimmed.split_once(':') {
            Some((k, v)) => (k.trim(), v.trim()),
            None => continue,
        };

        match key {
            "topic" => topic = Some(value.trim_matches('"').trim_matches('\'').to_string()),
            "created" => created = Some(value.trim_matches('"').trim_matches('\'').to_string()),
            "tags" => {
                tags = parse_yaml_list(value);
            }
            "issues" => {
                issues = parse_yaml_list(value)
                    .into_iter()
                    .filter_map(|s| s.parse::<u32>().ok())
                    .collect();
            }
            _ => {}
        }
    }

    if !found_close {
        return None;
    }

    let topic = topic.unwrap_or_else(|| {
        log::warn!("Research doc {} missing 'topic' front-matter", filename);
        filename.strip_suffix(".md").unwrap_or(filename).to_string()
    });
    let created = created.unwrap_or_else(|| {
        log::warn!("Research doc {} missing 'created' front-matter", filename);
        String::new()
    });

    Some(ResearchDocMeta {
        filename: filename.to_string(),
        topic,
        tags,
        issues,
        created,
    })
}

/// Parse a YAML inline list `[a, b, c]` into trimmed string items. Returns an
/// empty Vec if the value isn't a bracketed list (we don't support block-form
/// lists since the front-matter spec uses inline form).
fn parse_yaml_list(value: &str) -> Vec<String> {
    let trimmed = value.trim();
    let inner = match trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        Some(s) => s,
        None => return Vec::new(),
    };

    inner
        .split(',')
        .map(|s| s.trim().trim_matches('"').trim_matches('\'').to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Back up state.json before a destructive operation
#[tauri::command]
pub fn backup_state(tiki_path: Option<String>) -> Result<String, String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;
    let backup_path = fs_utils::backup_state(&path)?;
    Ok(backup_path.to_string_lossy().to_string())
}

/// List available state backups, newest first
#[tauri::command]
pub fn list_backups(tiki_path: Option<String>) -> Result<Vec<BackupInfo>, String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;
    fs_utils::list_backup_files(&path)
}

/// Restore state.json from a backup file
#[tauri::command]
pub fn restore_backup(backup_filename: String, tiki_path: Option<String>) -> Result<(), String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;
    fs_utils::restore_from_backup(&path, &backup_filename)
}

/// Restore state.json from a backup, with a pre-flight `.broken.json` safety
/// snapshot when the current state is unparseable. Used by the State
/// Recovery dialog so corrupt state is never silently overwritten.
#[tauri::command]
pub fn restore_backup_safe(
    backup_filename: String,
    tiki_path: Option<String>,
) -> Result<(), String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;
    fs_utils::restore_from_backup_safe(&path, &backup_filename)
}

/// Read raw text content of a backup file in `.tiki/backups/`. The frontend
/// recovery dialog uses this to preview a backup and validate parseability
/// before offering Restore.
#[tauri::command]
pub fn read_backup_content(
    backup_filename: String,
    tiki_path: Option<String>,
) -> Result<String, String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;
    fs_utils::read_backup_content(&path, &backup_filename)
}

/// Atomically write a fresh canonical state.json (`{schemaVersion: 1,
/// activeWork: {}}`). Pre-flight: snapshots the current file as
/// `state.{ts}.broken.json` if unparseable, or as a normal numbered backup
/// otherwise. Used by the Start Fresh action in the recovery dialog.
#[tauri::command]
pub fn write_fresh_state(tiki_path: Option<String>) -> Result<(), String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;
    fs_utils::write_fresh_state(&path)
}

/// Error returned when an IPC call arrives without a `.tiki` path (#313).
pub(crate) const NO_TIKI_PATH_ERR: &str =
    "No project selected: this call needs the project's .tiki path";

/// The ONE place an IPC command turns its optional `tiki_path` argument into a
/// path (#313). A missing or blank path is an error. It used to fall back to
/// the process cwd, which is how the wrong-project class (#25, #71, #126,
/// #133) kept coming back: the desktop's cwd is wherever it was launched from,
/// not the active project. `pub(crate)` so `config`, `state_transition` and
/// `watcher` route through it too. Guarded by `ipc_path_guard` below.
pub(crate) fn resolve_tiki_path(tiki_path: Option<&str>) -> Result<PathBuf, String> {
    tiki_path
        .filter(|p| !p.trim().is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| NO_TIKI_PATH_ERR.to_string())
}

/// Install or refresh the embedded Tiki framework commands into a project's
/// `.claude/commands/tiki/` directory and stamp `<project>/.tiki/.framework-version`
/// with the desktop binary's version.
#[tauri::command]
pub fn install_framework(app: AppHandle, project_path: String) -> Result<String, String> {
    let project = PathBuf::from(&project_path);
    if !project.exists() {
        return Err(format!("Project path does not exist: {}", project_path));
    }

    let version = app.package_info().version.to_string();
    install_framework_inner(&project, &version)?;
    Ok(version)
}

/// Write the embedded Tiki framework into `project`: `.claude/commands/tiki/*`,
/// `.claude/tiki/scripts/*`, the reconciler hook, and `.tiki/.framework-version`
/// stamped with `version`. AppHandle-free so it can be reused by
/// `init_tiki_project` and exercised directly in unit tests. Idempotent (overwrites
/// the embedded files in place).
fn install_framework_inner(project: &Path, version: &str) -> Result<(), String> {
    let commands_dir = project.join(".claude").join("commands").join("tiki");
    std::fs::create_dir_all(&commands_dir).map_err(|e| e.to_string())?;

    let mut installed = 0;
    for file in FRAMEWORK_COMMANDS.files() {
        let name = file
            .path()
            .file_name()
            .ok_or_else(|| "embedded framework file missing name".to_string())?;
        let target = commands_dir.join(name);
        std::fs::write(&target, file.contents()).map_err(|e| e.to_string())?;
        installed += 1;
    }

    // Remove command files Tiki shipped before but no longer ships (#303).
    // Only names on the legacy list; a user's own files are never touched.
    let removed = prune_legacy_commands(&commands_dir);
    if !removed.is_empty() {
        log::info!("Removed legacy Tiki v1 commands: {}", removed.join(", "));
    }

    // Install the scripts the commands + reconciler hook depend on (#251).
    let scripts_dir = project.join(".claude").join("tiki").join("scripts");
    std::fs::create_dir_all(&scripts_dir).map_err(|e| e.to_string())?;
    let mut scripts_installed = 0;
    for file in FRAMEWORK_SCRIPTS.files() {
        let name = file
            .path()
            .file_name()
            .ok_or_else(|| "embedded framework script missing name".to_string())?;
        std::fs::write(scripts_dir.join(name), file.contents()).map_err(|e| e.to_string())?;
        scripts_installed += 1;
    }

    // Register the reconciler Stop/SubagentStop hooks so pipeline state self-heals
    // even when an imperative transition is dropped (epic #244).
    ensure_reconciler_hook(project)?;

    let tiki_dir = project.join(".tiki");
    std::fs::create_dir_all(&tiki_dir).map_err(|e| e.to_string())?;
    std::fs::write(tiki_dir.join(".framework-version"), version).map_err(|e| e.to_string())?;

    log::info!(
        "Installed {} framework commands + {} scripts to {:?} (version {})",
        installed,
        scripts_installed,
        commands_dir,
        version
    );
    Ok(())
}

/// Initialize a greenfield (or existing) project as a Tiki project: install the
/// framework, seed a canonical `state.json` (never clobbering one that exists),
/// write a starter `.gitignore`, and — unless the project is already a git repo —
/// best-effort `git init` + an initial commit.
///
/// Returns a list of non-fatal warnings (e.g. a skipped git commit on a machine
/// without `user.name`/`user.email`). A git failure NEVER aborts init. Does NOT
/// call `switch_project` — the frontend sequences that after init (#285).
#[tauri::command]
pub fn init_tiki_project(
    app: AppHandle,
    project_path: String,
    init_git: Option<bool>,
) -> Result<Vec<String>, String> {
    let project = PathBuf::from(&project_path);
    if !project.exists() {
        return Err(format!("Project path does not exist: {}", project_path));
    }

    let mut warnings: Vec<String> = Vec::new();

    install_framework_inner(&project, &app.package_info().version.to_string())?;
    fs_utils::seed_state_if_absent(&project.join(".tiki"))?;
    fs_utils::write_starter_gitignore(&project)?;

    if init_git.unwrap_or(true) && !project.join(".git").exists() {
        // Best-effort: a git failure (e.g. missing user.name/user.email, or git
        // not installed) must not abort init — capture it as a warning.
        if let Err(e) = crate::github::git_init(project_path.clone()) {
            warnings.push(format!("git init/commit skipped: {e}"));
        } else if let Err(e) = crate::github::git_commit_all(
            project_path.clone(),
            "chore: initialize Tiki project".into(),
        ) {
            warnings.push(format!("git init/commit skipped: {e}"));
        }
    }

    Ok(warnings)
}

/// The Tiki hooks every copy install registers in `.claude/settings.json`:
/// (event, command, marker, matcher). An existing hook group whose command
/// contains the marker is replaced, so older paths and flag sets migrate. MUST
/// match `HOOK_COMMANDS` in packages/framework/install.js and the repo's own
/// `.claude/settings.json` (#306): UserPromptSubmit journals `/tiki:*`
/// invocations, PreToolUse blocks edits to an executing issue's locked
/// test-first files (#314, matcher = the file-editing tools), Stop reconciles
/// and detects dropped steps, SubagentStop only reconciles (it ends mid-turn,
/// so drop detection there would misfire).
pub(crate) const TIKI_HOOKS: [(&str, &str, &str, Option<&str>); 4] = [
    (
        "UserPromptSubmit",
        "node .claude/tiki/scripts/prompt-hook.mjs",
        "prompt-hook.mjs",
        None,
    ),
    (
        "PreToolUse",
        "node .claude/tiki/scripts/lock-hook.mjs",
        "lock-hook.mjs",
        Some("Edit|Write|MultiEdit|NotebookEdit"),
    ),
    (
        "Stop",
        "node .claude/tiki/scripts/reconcile-state.mjs --quiet --detect-drops",
        "reconcile-state.mjs",
        None,
    ),
    (
        "SubagentStop",
        "node .claude/tiki/scripts/reconcile-state.mjs --quiet",
        "reconcile-state.mjs",
        None,
    ),
];

/// Ensure the Tiki hooks (`TIKI_HOOKS`) exist in the project's
/// `.claude/settings.json` without clobbering other settings or other hooks.
/// Idempotent AND migration-aware: any prior hook group whose command mentions
/// the same script is removed before the canonical entry is re-added.
/// Mirrors `ensureReconcilerHook` in packages/framework/install.js.
fn ensure_reconciler_hook(project: &Path) -> Result<(), String> {
    let settings_path = project.join(".claude").join("settings.json");

    let mut settings: serde_json::Value = if settings_path.exists() {
        std::fs::read_to_string(&settings_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| serde_json::json!({}))
    } else {
        serde_json::json!({})
    };
    if !settings.is_object() {
        settings = serde_json::json!({});
    }

    let obj = settings.as_object_mut().unwrap();
    let hooks = obj
        .entry("hooks")
        .or_insert_with(|| serde_json::json!({}));
    if !hooks.is_object() {
        *hooks = serde_json::json!({});
    }
    let hooks_obj = hooks.as_object_mut().unwrap();

    for (event, cmd, marker, matcher) in TIKI_HOOKS {
        let existing = hooks_obj
            .get(event)
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        // Drop any prior group for this script (idempotent + path migration).
        let mut cleaned: Vec<serde_json::Value> = existing
            .into_iter()
            .filter(|group| {
                let mentions = group
                    .get("hooks")
                    .and_then(|h| h.as_array())
                    .map(|inner| {
                        inner.iter().any(|h| {
                            h.get("command")
                                .and_then(|c| c.as_str())
                                .map(|c| c.contains(marker))
                                .unwrap_or(false)
                        })
                    })
                    .unwrap_or(false);
                !mentions
            })
            .collect();
        let group = match matcher {
            Some(m) => serde_json::json!({
                "matcher": m,
                "hooks": [ { "type": "command", "command": cmd } ]
            }),
            None => serde_json::json!({
                "hooks": [ { "type": "command", "command": cmd } ]
            }),
        };
        cleaned.push(group);
        hooks_obj.insert(event.to_string(), serde_json::Value::Array(cleaned));
    }

    std::fs::create_dir_all(settings_path.parent().unwrap()).map_err(|e| e.to_string())?;
    let pretty = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&settings_path, pretty + "\n").map_err(|e| e.to_string())?;
    Ok(())
}

/// Read the installed framework version from `<project>/.tiki/.framework-version`,
/// or `None` if the file does not exist (i.e., the project pre-dates version stamping).
#[tauri::command]
pub fn read_framework_version(project_path: String) -> Result<Option<String>, String> {
    let path = PathBuf::from(project_path)
        .join(".tiki")
        .join(".framework-version");
    if !path.exists() {
        return Ok(None);
    }
    let contents = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    Ok(Some(contents.trim().to_string()))
}

/// Greenfield onboarding readiness for a project folder (#284). Each field
/// reports whether one setup step is done; the readiness-checklist UI (later
/// phases) consumes it.
///
/// Mirrors `tiki_doctor`'s "degraded is a field, not an Err" discipline: a
/// blank/missing/partial folder yields an all-false (or partial) report, NEVER
/// an `Err`. Every check is guarded so a missing path or file is simply `false`.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GreenfieldReport {
    /// `.tiki/.framework-version` exists (framework files installed).
    pub framework_installed: bool,
    /// `.tiki/state.json` exists.
    pub state_seeded: bool,
    /// `<project>/.git` exists as a directory.
    pub is_git_repo: bool,
    /// An `origin` git remote is configured.
    pub has_remote: bool,
    /// The `gh` CLI reports an authenticated session.
    pub gh_authenticated: bool,
    /// `<project>/.gitignore` exists.
    pub has_gitignore: bool,
}

/// Inspect `project_path` and report which greenfield setup steps are complete.
/// Pure inspection: mutates nothing, and a non-existent/empty/partial folder
/// yields an all-false (or partial) report rather than an `Err`.
#[tauri::command]
pub fn check_greenfield_readiness(project_path: String) -> Result<GreenfieldReport, String> {
    let project = PathBuf::from(&project_path);

    // framework_installed: reuse read_framework_version (Some => installed).
    // Guard against an Err so a missing/unreadable path is just `false`.
    let framework_installed = read_framework_version(project_path.clone())
        .map(|v| v.is_some())
        .unwrap_or(false);

    let state_seeded = project.join(".tiki").join("state.json").exists();

    let is_git_repo = project.join(".git").is_dir();

    // has_remote: Ok(Some(_)) => a remote is configured. Err (git missing, not a
    // repo) or Ok(None) (no origin) both collapse to `false`.
    let has_remote = matches!(crate::github::git_remote_get(project_path.clone()), Ok(Some(_)));

    // gh_authenticated: Ok(true) only; Err (gh missing) or Ok(false) => false.
    let gh_authenticated = matches!(crate::github::check_gh_auth(), Ok(true));

    let has_gitignore = project.join(".gitignore").exists();

    Ok(GreenfieldReport {
        framework_installed,
        state_seeded,
        is_git_repo,
        has_remote,
        gh_authenticated,
        has_gitignore,
    })
}

/// Read-only diagnostics over a `.tiki/` workspace — see `DiagnosticsReport`.
/// Reports framework version, `state.json` validity, per-release location/status
/// drift (`archivedButActive`), history↔JSON parity gaps, and reconciler-hook
/// presence. Pure inspection: mutates nothing and never returns Err for a merely
/// degraded workspace (a missing/invalid file is reported in a field, not raised).
///
/// `tiki_path` defaults to `<cwd>/.tiki` like `load_tiki_releases`.
#[tauri::command]
pub fn tiki_doctor(tiki_path: Option<String>) -> Result<DiagnosticsReport, String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;

    // framework_version: <tiki>/.framework-version, trimmed; None if absent.
    let framework_version = {
        let fv = path.join(".framework-version");
        if fv.exists() {
            std::fs::read_to_string(&fv)
                .ok()
                .map(|s| s.trim().to_string())
        } else {
            None
        }
    };

    // state.json validity + schemaVersion + activeWork count. A read/parse failure
    // is reported as state_valid=false rather than raised — diagnostics must work
    // even on a broken workspace.
    let (state_valid, schema_version, active_work_count) = match std::fs::read_to_string(
        path.join("state.json"),
    ) {
        Ok(content) => match serde_json::from_str::<TikiState>(&content) {
            Ok(state) => (true, Some(state.schema_version), state.active_work.len()),
            Err(_) => (false, None, 0),
        },
        Err(_) => (false, None, 0),
    };

    // release_checks: reuse the location-derived loader (archive/ => archived=true),
    // so this stays consistent with how the sidebar derives "completed".
    let mut release_checks = Vec::new();
    if let Ok(releases) =
        load_tiki_releases(Some(path.to_string_lossy().to_string()), Some(true))
    {
        for r in releases {
            let location = if r.archived { "archive" } else { "active" }.to_string();
            let status = match r.status {
                TikiReleaseStatus::Active => "active",
                TikiReleaseStatus::Completed => "completed",
                TikiReleaseStatus::Shipped => "shipped",
                TikiReleaseStatus::NotPlanned => "not_planned",
            }
            .to_string();
            // archived_but_active is the expected resting state for shipped releases
            // (see ReleaseCheck doc); computed faithfully, judged by the UI (#262).
            let archived_but_active = r.archived && r.status == TikiReleaseStatus::Active;
            release_checks.push(ReleaseCheck {
                version: r.version,
                location,
                status,
                archived_but_active,
            });
        }
    }

    let recent_releases_missing_json = compute_recent_releases_missing_json(&path);

    // tiki_path points at <project>/.tiki, so project-level checks (settings.json,
    // .claude/ scripts and commands) live in its parent.
    let project_root = path.parent();

    Ok(DiagnosticsReport {
        framework_version,
        state_valid,
        schema_version,
        active_work_count,
        release_checks,
        recent_releases_missing_json,
        reconciler_hook_installed: project_root.map(reconciler_hook_installed).unwrap_or(false),
        unresolved_script_paths: project_root
            .map(compute_unresolved_script_paths)
            .unwrap_or_default(),
        copy_install_detected: project_root
            .map(|p| p.join(".claude").join("commands").join("tiki").is_dir())
            .unwrap_or(false),
        unverified_shipped_criteria: compute_unverified_shipped_criteria(&path),
        stale_active_plans: compute_stale_active_plans(&path),
        legacy_artifacts: project_root
            .map(compute_legacy_artifacts)
            .unwrap_or_default(),
        workflow_findings: read_workflow_findings(&path),
        tracked_runtime_state: compute_tracked_runtime_state(&path),
    })
}

/// Runtime files under `.tiki/` that must never be tracked in git (#307).
const RUNTIME_STATE_FILES: [&str; 2] = ["state.json", "journal.ndjson"];

/// Which of `RUNTIME_STATE_FILES` git tracks in the repo that holds
/// `tiki_path` (#307). Runs `git ls-files` from inside `.tiki/`; returns
/// `.tiki/<name>` for each tracked file. Any failure (no git, not a repo)
/// yields an empty list: the check is advisory and never blocks diagnostics.
fn compute_tracked_runtime_state(tiki_path: &Path) -> Vec<String> {
    if !tiki_path.is_dir() {
        return Vec::new();
    }
    let output = crate::github::hidden_command("git")
        .arg("ls-files")
        .arg("--")
        .args(RUNTIME_STATE_FILES)
        .current_dir(tiki_path)
        .output();
    let Ok(output) = output else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let listed = String::from_utf8_lossy(&output.stdout);
    let mut tracked: Vec<String> = RUNTIME_STATE_FILES
        .iter()
        .filter(|name| listed.lines().any(|l| l.trim() == **name))
        .map(|name| format!(".tiki/{name}"))
        .collect();
    tracked.sort();
    tracked
}

/// Stems that mark a success-criterion description as plausibly visual/manual.
/// CANONICAL list — kept identical to the Node mirror in
/// `scripts/check-release-readiness.mjs` and documented in
/// `.tiki/research/visual-sc-surfacing.md`. Matched as lowercase substrings
/// (dependency-free; the `regex` crate is intentionally NOT a dependency).
const VISUAL_SC_STEMS: [&str; 25] = [
    "render", "display", "look", "visual", "blink", "flicker", "fram", "snapp", "animat", "button",
    "panel", "badge", "color", "colour", "icon", "layout", "screen", "pixel", "scroll", "hover",
    "theme", "css", "styl", "tauri:dev", "eyes",
];

/// `category` values (lowercased) that are inherently visual/manual.
const VISUAL_SC_CATEGORIES: [&str; 4] = ["visual", "manual", "ux", "ui"];

/// Whether a success criterion is plausibly visual/manual (the #281 heuristic):
/// its lowercased `category` is one of {visual, manual, ux, ui}, OR its
/// lowercased `description` contains any canonical stem. Heuristic by design —
/// over-flagging an automated SC is a minor annoyance (it's an info checklist,
/// never a blocker). Keep IDENTICAL to the Node mirror.
fn is_visual_criterion(category: Option<&str>, description: &str) -> bool {
    if let Some(cat) = category {
        let cat = cat.to_lowercase();
        if VISUAL_SC_CATEGORIES.contains(&cat.as_str()) {
            return true;
        }
    }
    let desc = description.to_lowercase();
    VISUAL_SC_STEMS.iter().any(|stem| desc.contains(stem))
}

/// Recency window for `compute_unverified_shipped_criteria` (#301). After #300
/// archived ~118 ancient plans, an unbounded archive scan would flood the
/// pending-verification checklist with years-old SCs nobody will ever confirm.
/// A plan's criteria are surfaced only when its newest parseable timestamp
/// (`auditedAt`, `phases[].completedAt/startedAt`, `createdAt` — see
/// `plan_newest_timestamp`) is within this many days of now; plans with NO
/// parseable timestamp are treated as ancient and excluded (every plan the
/// framework writes carries `createdAt`, so only pre-framework relics lack one).
///
/// Chosen over the alternative issue-number floor because a number floor is
/// repo-specific (meaningless in any other project running the desktop app),
/// while recency generalizes and matches the checklist's intent: it is a
/// "verify soon after shipping" nudge, not a historical ledger.
const UNVERIFIED_SC_MAX_AGE_DAYS: i64 = 30;

/// Whether a plan's newest timestamp falls inside the #301 recency window.
/// `None` (no parseable timestamp) is OUT of the window — see
/// `UNVERIFIED_SC_MAX_AGE_DAYS`. A malformed timestamp string is likewise out.
fn within_unverified_sc_window(newest: Option<&str>) -> bool {
    let Some(ts) = newest else { return false };
    let Ok(dt) = chrono::DateTime::parse_from_rfc3339(ts) else {
        return false;
    };
    let age = chrono::Utc::now().signed_duration_since(dt.with_timezone(&chrono::Utc));
    age.num_days() <= UNVERIFIED_SC_MAX_AGE_DAYS
}

/// Newest parseable ISO-8601 timestamp in a plan JSON: the lexicographic max of
/// `auditedAt`, `createdAt`, and every phase's `completedAt`/`startedAt`
/// (RFC 3339 strings order chronologically). `None` when the plan carries no
/// non-empty timestamp strings.
fn plan_newest_timestamp(plan: &serde_json::Value) -> Option<String> {
    let mut newest: Option<String> = None;
    let mut consider = |v: &serde_json::Value| {
        if let Some(s) = v.as_str() {
            if !s.is_empty() && newest.as_deref().map_or(true, |cur| s > cur) {
                newest = Some(s.to_string());
            }
        }
    };
    consider(&plan["auditedAt"]);
    consider(&plan["createdAt"]);
    if let Some(phases) = plan["phases"].as_array() {
        for phase in phases {
            consider(&phase["completedAt"]);
            consider(&phase["startedAt"]);
        }
    }
    newest
}

/// Scan `<tiki>/plans/archive/issue-<N>.json` for success criteria left
/// `verified:false` that look visual/manual (`is_visual_criterion`). These ship
/// un-flipped because only a human can confirm them in `tauri:dev`/the installer
/// (#281). Returns `{issue, id, description}` sorted by (issue, id).
///
/// Recency cutoff (#301): only plans whose newest parseable timestamp is within
/// `UNVERIFIED_SC_MAX_AGE_DAYS` of now are scanned — see that constant's doc for
/// the rationale and the deliberate exclusion of timestampless plans.
///
/// Defensive: a single unreadable / unparseable / mis-named file is skipped — the
/// whole scan never fails (diagnostics must work on a degraded workspace). The
/// issue number is parsed from the filename (`issue-42.json` => 42); a file whose
/// stem is not `issue-<digits>` is ignored.
fn compute_unverified_shipped_criteria(tiki_path: &Path) -> Vec<UnverifiedCriterion> {
    let archive_dir = tiki_path.join("plans").join("archive");
    let entries = match std::fs::read_dir(&archive_dir) {
        Ok(e) => e,
        Err(_) => return Vec::new(),
    };

    let mut out: Vec<UnverifiedCriterion> = Vec::new();
    for entry in entries.flatten() {
        let file_path = entry.path();
        if file_path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        // Parse the issue number from `issue-<N>.json`.
        let issue = match file_path
            .file_stem()
            .and_then(|s| s.to_str())
            .and_then(|stem| stem.strip_prefix("issue-"))
            .and_then(|n| n.parse::<u32>().ok())
        {
            Some(n) => n,
            None => continue,
        };

        let content = match std::fs::read_to_string(&file_path) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let value: serde_json::Value = match serde_json::from_str(&content) {
            Ok(v) => v,
            Err(_) => continue,
        };

        // #301 recency cutoff — ancient (or timestampless) archived plans are
        // not actionable verification work; skip them entirely.
        let newest = plan_newest_timestamp(&value);
        if !within_unverified_sc_window(newest.as_deref()) {
            continue;
        }

        let criteria = match value.get("successCriteria").and_then(|v| v.as_array()) {
            Some(a) => a,
            None => continue,
        };
        for sc in criteria {
            // Only criteria explicitly left verified:false (not absent/true).
            if sc.get("verified").and_then(|v| v.as_bool()) != Some(false) {
                continue;
            }
            let description = sc
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let category = sc.get("category").and_then(|v| v.as_str());
            if !is_visual_criterion(category, description) {
                continue;
            }
            let id = sc
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            out.push(UnverifiedCriterion {
                issue,
                id,
                description: description.to_string(),
            });
        }
    }

    out.sort_by(|a, b| a.issue.cmp(&b.issue).then_with(|| a.id.cmp(&b.id)));
    out
}

/// Scan `<tiki>/plans/*.json` (the ACTIVE location, not `plans/archive/`) for
/// plans whose issue already finished — the #300/#301 stale-plan drift class.
///
/// "Finished" = the issue number appears in `history.recentIssues`,
/// `history.lastCompletedIssue`, or any `history.recentReleases[].issues` list.
/// LOCAL check only, deliberately: history membership is free and offline; a
/// `gh`-backed closed-issue cross-check is a possible later enhancement.
///
/// Exclusion (MUST hold): any issue currently in `activeWork` — regardless of
/// status, matched via issue entries (`issue.number` / `issue:N` key) AND every
/// release entry's `release.issues` list — is live work and is never flagged.
/// Live issues legitimately have an active plan, and a running release's
/// completed children stay in `activeWork` (with their plans possibly still
/// active) until the release itself ships.
///
/// Defensive: a missing/unparseable `state.json` or plans dir yields `[]`; a
/// single unreadable plan is still reported (with `newest_timestamp: None`
/// computed leniently). Sorted by issue number.
fn compute_stale_active_plans(tiki_path: &Path) -> Vec<StaleActivePlan> {
    use std::collections::HashSet;

    // Value-based traversal: diagnostics must work on a degraded workspace, so
    // we never require state.json to satisfy the full TikiState shape.
    let state: serde_json::Value = match std::fs::read_to_string(tiki_path.join("state.json")) {
        Ok(content) => match serde_json::from_str(&content) {
            Ok(v) => v,
            Err(_) => return Vec::new(),
        },
        Err(_) => return Vec::new(),
    };

    // Finished issues per history (recentIssues entries may be bare numbers or
    // `{number}` records; recentReleases carry plain-number issue lists).
    let mut finished: HashSet<u64> = HashSet::new();
    let history = &state["history"];
    if let Some(recs) = history["recentIssues"].as_array() {
        for rec in recs {
            if let Some(n) = rec.as_u64().or_else(|| rec["number"].as_u64()) {
                finished.insert(n);
            }
        }
    }
    if let Some(n) = history["lastCompletedIssue"]["number"].as_u64() {
        finished.insert(n);
    }
    if let Some(rels) = history["recentReleases"].as_array() {
        for rel in rels {
            if let Some(issues) = rel["issues"].as_array() {
                for issue in issues {
                    if let Some(n) = issue.as_u64().or_else(|| issue["number"].as_u64()) {
                        finished.insert(n);
                    }
                }
            }
        }
    }

    // Live issues: everything referenced by activeWork, ANY status.
    let mut live: HashSet<u64> = HashSet::new();
    if let Some(work) = state["activeWork"].as_object() {
        for (key, entry) in work {
            if let Some(n) = entry["issue"]["number"].as_u64() {
                live.insert(n);
            } else if let Some(n) = key.strip_prefix("issue:").and_then(|r| r.parse().ok()) {
                live.insert(n);
            }
            if let Some(issues) = entry["release"]["issues"].as_array() {
                for issue in issues {
                    if let Some(n) = issue.as_u64().or_else(|| issue["number"].as_u64()) {
                        live.insert(n);
                    }
                }
            }
        }
    }

    let plans_dir = tiki_path.join("plans");
    let entries = match std::fs::read_dir(&plans_dir) {
        Ok(e) => e,
        Err(_) => return Vec::new(),
    };

    let mut out: Vec<StaleActivePlan> = Vec::new();
    for entry in entries.flatten() {
        let file_path = entry.path();
        if !file_path.is_file() {
            continue; // skips the archive/ subdirectory
        }
        let issue = match file_path
            .file_stem()
            .and_then(|s| s.to_str())
            .and_then(|stem| stem.strip_prefix("issue-"))
            .and_then(|n| n.parse::<u64>().ok())
        {
            Some(n) if file_path.extension().and_then(|e| e.to_str()) == Some("json") => n,
            _ => continue,
        };
        if !finished.contains(&issue) || live.contains(&issue) {
            continue;
        }
        let newest_timestamp = std::fs::read_to_string(&file_path)
            .ok()
            .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
            .and_then(|plan| plan_newest_timestamp(&plan));
        out.push(StaleActivePlan {
            issue: issue as u32,
            plan_path: format!("plans/issue-{}.json", issue),
            newest_timestamp,
        });
    }

    out.sort_by_key(|p| p.issue);
    out
}

/// One-shot fixer for the `archivedButActive` residue (#276): scan
/// `<tiki>/releases/archive/*.json` and, for every def whose `status` is not
/// already `"shipped"`, rewrite it with `status:"shipped"` while preserving ALL
/// other fields verbatim. Returns the count of files actually rewritten.
///
/// Location (`archive/`) is the sole source of the "completed" truth (#259); this
/// command only reconciles the cosmetic `status` field on disk so status-field
/// readers (e.g. `check-release-readiness.mjs`) don't get misled. We edit a parsed
/// `serde_json::Value` rather than round-tripping through `TikiRelease` so no
/// unmodeled fields are dropped. Atomic write via `fs_utils::atomic_write`.
///
/// A single unreadable / unparseable / non-object file is skipped (logged at warn),
/// never failing the whole operation. `tiki_path` defaults to `<cwd>/.tiki`.
#[tauri::command]
pub fn normalize_archived_releases(tiki_path: Option<String>) -> Result<usize, String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;

    let archive_dir = path.join("releases").join("archive");
    if !archive_dir.exists() {
        return Ok(0);
    }

    let entries = match std::fs::read_dir(&archive_dir) {
        Ok(e) => e,
        Err(e) => {
            log::warn!("Failed to read archive dir {:?}: {}", archive_dir, e);
            return Ok(0);
        }
    };

    let mut fixed = 0usize;
    for entry in entries.flatten() {
        let file_path = entry.path();
        if !file_path.extension().map_or(false, |ext| ext == "json") {
            continue;
        }

        let content = match std::fs::read_to_string(&file_path) {
            Ok(c) => c,
            Err(e) => {
                log::warn!("Failed to read archived release {:?}: {}", file_path, e);
                continue;
            }
        };

        let mut value: serde_json::Value = match serde_json::from_str(&content) {
            Ok(v) => v,
            Err(e) => {
                log::warn!("Failed to parse archived release {:?}: {}", file_path, e);
                continue;
            }
        };

        let obj = match value.as_object_mut() {
            Some(o) => o,
            None => {
                log::warn!("Archived release {:?} is not a JSON object; skipping", file_path);
                continue;
            }
        };

        // Already shipped? leave the file byte-for-byte untouched.
        let already_shipped = obj
            .get("status")
            .and_then(|s| s.as_str())
            .map(|s| s == "shipped")
            .unwrap_or(false);
        if already_shipped {
            continue;
        }

        obj.insert(
            "status".to_string(),
            serde_json::Value::String("shipped".to_string()),
        );

        let serialized = match serde_json::to_string_pretty(&value) {
            Ok(s) => s,
            Err(e) => {
                log::warn!("Failed to serialize archived release {:?}: {}", file_path, e);
                continue;
            }
        };

        if let Err(e) = fs_utils::atomic_write(&file_path, &serialized) {
            log::warn!("Failed to rewrite archived release {:?}: {}", file_path, e);
            continue;
        }
        fixed += 1;
    }

    Ok(fixed)
}

/// One-shot fixer for stale ACTIVE-location release defs (#301) — the REVERSE of
/// `normalize_archived_releases`' residue: a def still sitting in `releases/`
/// whose own `status` says it finished (anything but `"active"`). Location is
/// the sole completed-truth (#259/#276), so the fix is to MOVE the file into
/// `releases/archive/`, mirroring `migrate-stale-artifacts.mjs`: a
/// completed/shipped status is rewritten to `"shipped"` first (edited on a
/// parsed `serde_json::Value` so unmodeled fields survive); other non-active
/// statuses (e.g. `not_planned`) move as-is — the location move alone corrects
/// the UI. Returns the count of defs moved.
///
/// A live def (`status:"active"`) is NEVER touched. A single unreadable /
/// unparseable file, or one whose archive destination already exists, is
/// skipped with a warning — the whole operation never fails part-way.
/// `tiki_path` defaults to `<cwd>/.tiki`.
#[tauri::command]
pub fn archive_stale_release_defs(tiki_path: Option<String>) -> Result<usize, String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;

    let releases_dir = path.join("releases");
    let entries = match std::fs::read_dir(&releases_dir) {
        Ok(e) => e,
        Err(_) => return Ok(0),
    };
    let archive_dir = releases_dir.join("archive");

    let mut moved = 0usize;
    for entry in entries.flatten() {
        let file_path = entry.path();
        if !file_path.is_file() || file_path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }

        let content = match std::fs::read_to_string(&file_path) {
            Ok(c) => c,
            Err(e) => {
                log::warn!("Failed to read release def {:?}: {}", file_path, e);
                continue;
            }
        };
        let mut value: serde_json::Value = match serde_json::from_str(&content) {
            Ok(v) => v,
            Err(e) => {
                log::warn!("Failed to parse release def {:?}: {}", file_path, e);
                continue;
            }
        };
        let status = value
            .get("status")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string();
        if status == "active" {
            continue; // live release — never touched
        }

        let file_name = match file_path.file_name() {
            Some(n) => n.to_os_string(),
            None => continue,
        };
        let dest = archive_dir.join(&file_name);
        if dest.exists() {
            log::warn!(
                "Archive already has {:?}; leaving the active copy untouched",
                file_name
            );
            continue;
        }

        // completed/shipped normalize to "shipped" (the archived resting state);
        // anything else (e.g. not_planned) keeps its status — location is the fix.
        if status == "completed" || status == "shipped" {
            if let Some(obj) = value.as_object_mut() {
                obj.insert(
                    "status".to_string(),
                    serde_json::Value::String("shipped".to_string()),
                );
            }
            let serialized = match serde_json::to_string_pretty(&value) {
                Ok(s) => s,
                Err(e) => {
                    log::warn!("Failed to serialize release def {:?}: {}", file_path, e);
                    continue;
                }
            };
            if let Err(e) = fs_utils::atomic_write(&file_path, &serialized) {
                log::warn!("Failed to rewrite release def {:?}: {}", file_path, e);
                continue;
            }
        }

        if let Err(e) = std::fs::create_dir_all(&archive_dir) {
            log::warn!("Failed to create {:?}: {}", archive_dir, e);
            continue;
        }
        if let Err(e) = std::fs::rename(&file_path, &dest) {
            log::warn!("Failed to move {:?} into archive: {}", file_path, e);
            continue;
        }
        moved += 1;
    }

    Ok(moved)
}

/// One-shot fixer for the `staleActivePlans` finding (#301): recompute the
/// stale set with `compute_stale_active_plans` (so the Fix moves EXACTLY what
/// the doctor reported — same history-membership rule, same activeWork
/// exclusions) and move each plan into `plans/archive/`. Mirrors
/// `migrate-stale-artifacts.mjs`: non-completed/skipped phase statuses are
/// normalized to `"completed"` before the move (the issue finished; a stuck
/// `executing` phase status is recording drift, and archived-plan consumers
/// like `deriveCriteriaChecklist` treat completed phases as done). Returns the
/// count of plans moved.
///
/// A plan whose archive destination already exists is skipped with a warning
/// (never overwrite an existing archived copy); a single read/parse/write
/// failure skips that plan only. `tiki_path` defaults to `<cwd>/.tiki`.
#[tauri::command]
pub fn archive_stale_plans(tiki_path: Option<String>) -> Result<usize, String> {
    let path = resolve_tiki_path(tiki_path.as_deref())?;

    let plans_dir = path.join("plans");
    let archive_dir = plans_dir.join("archive");

    let mut moved = 0usize;
    for stale in compute_stale_active_plans(&path) {
        let file_name = format!("issue-{}.json", stale.issue);
        let from = plans_dir.join(&file_name);
        let dest = archive_dir.join(&file_name);
        if dest.exists() {
            log::warn!(
                "Archive already has {}; leaving the active copy untouched",
                file_name
            );
            continue;
        }

        let content = match std::fs::read_to_string(&from) {
            Ok(c) => c,
            Err(e) => {
                log::warn!("Failed to read plan {:?}: {}", from, e);
                continue;
            }
        };
        let mut value: serde_json::Value = match serde_json::from_str(&content) {
            Ok(v) => v,
            Err(e) => {
                log::warn!("Failed to parse plan {:?}: {}", from, e);
                continue;
            }
        };

        // Normalize phase statuses (mirrors the #300 migration): the issue is
        // finished, so anything not completed/skipped is recording drift.
        if let Some(phases) = value.get_mut("phases").and_then(|p| p.as_array_mut()) {
            for phase in phases {
                let keep = matches!(
                    phase.get("status").and_then(|s| s.as_str()),
                    Some("completed") | Some("skipped")
                );
                if !keep {
                    if let Some(obj) = phase.as_object_mut() {
                        obj.insert(
                            "status".to_string(),
                            serde_json::Value::String("completed".to_string()),
                        );
                    }
                }
            }
        }

        let serialized = match serde_json::to_string_pretty(&value) {
            Ok(s) => s,
            Err(e) => {
                log::warn!("Failed to serialize plan {:?}: {}", from, e);
                continue;
            }
        };
        if let Err(e) = fs_utils::atomic_write(&from, &serialized) {
            log::warn!("Failed to rewrite plan {:?}: {}", from, e);
            continue;
        }

        if let Err(e) = std::fs::create_dir_all(&archive_dir) {
            log::warn!("Failed to create {:?}: {}", archive_dir, e);
            continue;
        }
        if let Err(e) = std::fs::rename(&from, &dest) {
            log::warn!("Failed to move {:?} into archive: {}", from, e);
            continue;
        }
        moved += 1;
    }

    Ok(moved)
}

/// Versions that shipped by some evidence but have no matching `{version}.json`
/// in either `releases/` or `releases/archive/`. Evidence sources:
///
/// 1. `<tiki>/state.json` `history.recentReleases` — the original #261 parity
///    check (release in history, definition file gone).
/// 2. `{version}-changelog.md` stems under `releases/` and `releases/archive/`
///    (#301) — a changelog-only ghost (the v0.7.4 case: changelog written,
///    absent from history AND both def locations) was invisible to source 1.
///
/// Distinct from `check_release_json_parity`, which compares changelogs↔JSON at
/// release time; this is the doctor's standing drift check. Returns sorted,
/// deduped versions; an unreadable state.json contributes no history candidates
/// (changelog stems are still scanned — diagnostics work on degraded workspaces).
fn compute_recent_releases_missing_json(tiki_path: &Path) -> Vec<String> {
    use std::collections::HashSet;

    // Candidate versions from state.json history (lenient: unreadable => none).
    let mut candidates: Vec<String> = std::fs::read_to_string(tiki_path.join("state.json"))
        .ok()
        .and_then(|content| serde_json::from_str::<TikiState>(&content).ok())
        .and_then(|state| state.history)
        .and_then(|h| h.recent_releases)
        .map(|rs| rs.into_iter().map(|r| r.version).collect())
        .unwrap_or_default();

    // Versions with a JSON def in releases/ or releases/archive/ — and candidate
    // versions from changelog stems in the same two directories (#301).
    let releases_dir = tiki_path.join("releases");
    let mut present: HashSet<String> = HashSet::new();
    for dir in [releases_dir.clone(), releases_dir.join("archive")] {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if let Some(v) = name.strip_suffix(".json") {
                    present.insert(v.to_string());
                } else if let Some(v) = name.strip_suffix("-changelog.md") {
                    candidates.push(v.to_string());
                }
            }
        }
    }

    let mut missing: Vec<String> = candidates
        .into_iter()
        .filter(|v| !present.contains(v))
        .collect();
    missing.sort();
    missing.dedup();
    missing
}

/// Whether `<project>/.claude/settings.json` registers the reconciler
/// (`reconcile-state.mjs`) under a `Stop` or `SubagentStop` hook. Robust to a
/// missing or unparseable settings file — returns `false`, never errors. Mirrors
/// the `reconcile_groups` test helper's traversal but answers a yes/no question.
fn reconciler_hook_installed(project: &Path) -> bool {
    let settings_path = project.join(".claude").join("settings.json");
    let settings: serde_json::Value = match std::fs::read_to_string(&settings_path) {
        Ok(content) => match serde_json::from_str(&content) {
            Ok(v) => v,
            Err(_) => return false,
        },
        Err(_) => return false,
    };

    ["Stop", "SubagentStop"].iter().any(|event| {
        settings["hooks"][event]
            .as_array()
            .map(|groups| {
                groups.iter().any(|g| {
                    g["hooks"]
                        .as_array()
                        .map(|hs| {
                            hs.iter().any(|h| {
                                h["command"]
                                    .as_str()
                                    .map(|c| c.contains("reconcile-state.mjs"))
                                    .unwrap_or(false)
                            })
                        })
                        .unwrap_or(false)
                })
            })
            .unwrap_or(false)
    })
}

/// The script floor every Tiki install needs at `.claude/tiki/scripts/`, no
/// matter the distribution channel. Plugin-only installs serve command bodies
/// from the plugin, so there are no local command files to scan — but those
/// bodies still invoke these project-relative scripts (#268).
const CANONICAL_TIKI_SCRIPTS: [&str; 4] = [
    "state.mjs",
    "reconcile-state.mjs",
    "run-hook.mjs",
    "mark-audited.mjs",
];

/// Project-relative script paths that Tiki command bodies depend on but that
/// do not exist under `project_root` (#268 Fix B). Always checks the canonical
/// floor (`CANONICAL_TIKI_SCRIPTS` at `.claude/tiki/scripts/`); additionally,
/// on a copy install (`.claude/commands/tiki/` present) scans each installed
/// command file for `node .claude/...mjs` invocations and checks those too.
/// Returns deduped, sorted, forward-slash paths (stable for the frontend
/// across OSes). Read failures are skipped — empty/partial, never Err/panic.
fn compute_unresolved_script_paths(project_root: &Path) -> Vec<String> {
    use std::collections::BTreeSet;

    // BTreeSet gives dedupe + sorted order for free.
    let mut missing: BTreeSet<String> = BTreeSet::new();

    let scripts_dir = project_root.join(".claude").join("tiki").join("scripts");
    for name in CANONICAL_TIKI_SCRIPTS {
        if !scripts_dir.join(name).exists() {
            missing.insert(format!(".claude/tiki/scripts/{}", name));
        }
    }

    // Copy-install channel: also honor whatever the installed command bodies
    // actually invoke (e.g. project-specific extras beyond the floor).
    let commands_dir = project_root.join(".claude").join("commands").join("tiki");
    if let Ok(entries) = std::fs::read_dir(&commands_dir) {
        for entry in entries.flatten() {
            let file = entry.path();
            if file.extension().and_then(|e| e.to_str()) != Some("md") {
                continue;
            }
            if let Ok(content) = std::fs::read_to_string(&file) {
                for rel in extract_script_invocations(&content) {
                    // Forward-slash relative paths join fine on Windows too.
                    if !project_root.join(&rel).exists() {
                        missing.insert(rel);
                    }
                }
            }
        }
    }

    missing.into_iter().collect()
}

/// Extract `node .claude/...mjs` invocations from a command body. A simple
/// scan: at each literal `node .claude/`, take the token up to the next
/// whitespace / quote / backtick; keep it only if it ends with `.mjs` and does
/// not involve `CLAUDE_PLUGIN_ROOT` (those resolve outside the project).
fn extract_script_invocations(content: &str) -> Vec<String> {
    const MARKER: &str = "node .claude/";
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(idx) = content[from..].find(MARKER) {
        // Token starts right after "node " (so it begins with ".claude/").
        let start = from + idx + "node ".len();
        let rest = &content[start..];
        let end = rest
            .find(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == '`')
            .unwrap_or(rest.len());
        let token = &rest[..end];
        if token.ends_with(".mjs") && !token.contains("CLAUDE_PLUGIN_ROOT") {
            out.push(token.to_string());
        }
        from = start;
    }
    out
}

// ── Tiki v1 leftovers (#303) ────────────────────────────────────────────────

/// Command names Tiki shipped before and no longer ships, parsed from the
/// marker block in the embedded `legacy-files.mjs` (the single source of truth,
/// shared with install.js and `/tiki:version`). One quoted name per line.
fn legacy_command_names() -> Vec<String> {
    let src = FRAMEWORK_SCRIPTS
        .get_file("legacy-files.mjs")
        .and_then(|f| f.contents_utf8())
        .unwrap_or("");
    let mut inside = false;
    let mut out = Vec::new();
    for line in src.lines() {
        let t = line.trim();
        if t.contains("LEGACY-COMMANDS-BEGIN") {
            inside = true;
        } else if t.contains("LEGACY-COMMANDS-END") {
            break;
        } else if inside {
            let name = t.trim_end_matches(',').trim_matches(|c| c == '\'' || c == '"');
            if !name.is_empty() && !name.starts_with("//") {
                out.push(name.to_lowercase());
            }
        }
    }
    out
}

/// Stems of the command files this binary installs.
fn current_command_names() -> Vec<String> {
    FRAMEWORK_COMMANDS
        .files()
        .filter_map(|f| f.path().file_stem().and_then(|s| s.to_str()))
        .map(|s| s.to_lowercase())
        .collect()
}

/// File names in `commands_dir` that are legacy Tiki commands (case-insensitive,
/// regular files only) and not current ones. Sorted.
fn legacy_command_files(commands_dir: &Path) -> Vec<String> {
    let legacy = legacy_command_names();
    let current = current_command_names();
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(commands_dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let lower = name.to_lowercase();
        let Some(stem) = lower.strip_suffix(".md") else {
            continue;
        };
        if !legacy.iter().any(|n| n == stem) || current.iter().any(|n| n == stem) {
            continue;
        }
        if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            out.push(name);
        }
    }
    out.sort();
    out
}

/// Delete legacy command files from `commands_dir`; returns what it removed.
/// Mirrors `pruneLegacyCommands` in legacy-files.mjs.
fn prune_legacy_commands(commands_dir: &Path) -> Vec<String> {
    legacy_command_files(commands_dir)
        .into_iter()
        .filter(|name| std::fs::remove_file(commands_dir.join(name)).is_ok())
        .collect()
}

/// Doctor check (#303): v1 command files and an orphaned
/// `.tiki/state/current.json` under `project_root`. Read-only.
fn compute_legacy_artifacts(project_root: &Path) -> LegacyArtifacts {
    let commands_dir = project_root.join(".claude").join("commands").join("tiki");
    LegacyArtifacts {
        legacy_command_files: legacy_command_files(&commands_dir)
            .into_iter()
            .map(|f| format!(".claude/commands/tiki/{}", f))
            .collect(),
        orphaned_state_view: project_root
            .join(".tiki")
            .join("state")
            .join("current.json")
            .is_file(),
    }
}

// ── Workflow findings (#306) ────────────────────────────────────────────────

/// How many of the newest findings the doctor returns.
const WORKFLOW_FINDINGS_RECENT: usize = 10;

/// Doctor read of `<tiki>/insights/findings.ndjson`: totals by kind and the
/// newest entries. A missing file or torn line is skipped, never an error.
fn read_workflow_findings(tiki_path: &Path) -> WorkflowFindings {
    let raw = match std::fs::read_to_string(tiki_path.join("insights").join("findings.ndjson")) {
        Ok(s) => s,
        Err(_) => return WorkflowFindings::default(),
    };
    let text = |v: &serde_json::Value, k: &str| v.get(k).and_then(|x| x.as_str()).map(String::from);
    let mut all: Vec<WorkflowFinding> = Vec::new();
    for line in raw.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
            continue;
        };
        if !v.is_object() {
            continue;
        }
        // dropped-step records the expected step(s) as an array.
        let step = text(&v, "step").or_else(|| {
            v.get("expected").and_then(|e| e.as_array()).map(|a| {
                a.iter().filter_map(|s| s.as_str()).collect::<Vec<_>>().join("|")
            })
        });
        all.push(WorkflowFinding {
            ts: text(&v, "ts"),
            kind: text(&v, "kind").unwrap_or_else(|| "unknown".to_string()),
            command: text(&v, "command"),
            work_id: text(&v, "workId"),
            step,
            detail: text(&v, "detail"),
        });
    }
    let mut by_kind = std::collections::BTreeMap::new();
    for f in &all {
        *by_kind.entry(f.kind.clone()).or_insert(0) += 1;
    }
    let total = all.len();
    let recent = all.into_iter().rev().take(WORKFLOW_FINDINGS_RECENT).collect();
    WorkflowFindings {
        total,
        by_kind,
        recent,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_tiki_path_returns_explicit_override() {
        let explicit = "/some/explicit/.tiki";
        let resolved = resolve_tiki_path(Some(explicit)).unwrap();
        assert_eq!(resolved, PathBuf::from(explicit));
    }

    /// #313: no path is an error, never the process cwd.
    #[test]
    fn resolve_tiki_path_errors_without_a_path() {
        assert_eq!(resolve_tiki_path(None).unwrap_err(), NO_TIKI_PATH_ERR);
        assert_eq!(resolve_tiki_path(Some("")).unwrap_err(), NO_TIKI_PATH_ERR);
        assert_eq!(resolve_tiki_path(Some("   ")).unwrap_err(), NO_TIKI_PATH_ERR);
    }

    fn temp_project(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("tiki-hook-{}-{}", tag, nanos));
        std::fs::create_dir_all(dir.join(".claude")).unwrap();
        dir
    }

    fn git_in(dir: &Path, args: &[&str]) {
        let status = crate::github::hidden_command("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git runs");
        assert!(status.status.success(), "git {:?} failed: {:?}", args, status);
    }

    /// #307: the doctor flags runtime state that git still tracks, and only it.
    #[test]
    fn tiki_doctor_flags_tracked_runtime_state() {
        let project = temp_project("tracked-runtime");
        let tiki = project.join(".tiki");
        std::fs::create_dir_all(tiki.join("plans")).unwrap();
        std::fs::write(tiki.join("state.json"), r#"{"schemaVersion":1,"activeWork":{}}"#).unwrap();
        std::fs::write(tiki.join("journal.ndjson"), "").unwrap();
        std::fs::write(tiki.join("plans").join("issue-1.json"), "{}").unwrap();

        // Not a git repo yet: nothing to flag, no error.
        assert!(compute_tracked_runtime_state(&tiki).is_empty());

        git_in(&project, &["init", "-q"]);
        git_in(&project, &["add", ".tiki/state.json", ".tiki/journal.ndjson", ".tiki/plans/issue-1.json"]);
        let report = tiki_doctor(Some(tiki.to_string_lossy().to_string())).unwrap();
        assert_eq!(
            report.tracked_runtime_state,
            vec![".tiki/journal.ndjson".to_string(), ".tiki/state.json".to_string()]
        );

        // Untracking them (the #307 fix) clears the finding; tracked plans are fine.
        git_in(&project, &["rm", "-q", "--cached", ".tiki/state.json", ".tiki/journal.ndjson"]);
        assert!(compute_tracked_runtime_state(&tiki).is_empty());
        let _ = std::fs::remove_dir_all(&project);
    }

    fn read_settings(project: &Path) -> serde_json::Value {
        let s = std::fs::read_to_string(project.join(".claude").join("settings.json")).unwrap();
        serde_json::from_str(&s).unwrap()
    }

    fn reconcile_groups(settings: &serde_json::Value, event: &str) -> usize {
        settings["hooks"][event]
            .as_array()
            .map(|groups| {
                groups
                    .iter()
                    .filter(|g| {
                        g["hooks"]
                            .as_array()
                            .map(|hs| {
                                hs.iter().any(|h| {
                                    h["command"]
                                        .as_str()
                                        .map(|c| c.contains("reconcile-state.mjs"))
                                        .unwrap_or(false)
                                })
                            })
                            .unwrap_or(false)
                    })
                    .count()
            })
            .unwrap_or(0)
    }

    #[test]
    fn ensure_reconciler_hook_preserves_other_settings_and_is_idempotent() {
        let project = temp_project("idem");
        // Pre-existing settings: an unrelated plugin, an OLD reconcile hook at a
        // different path, and an unrelated PreToolUse hook.
        let initial = serde_json::json!({
            "enabledPlugins": { "understand-anything@understand-anything": true },
            "hooks": {
                "Stop": [
                    { "hooks": [ { "type": "command", "command": "node packages/framework/scripts/reconcile-state.mjs --quiet" } ] }
                ],
                "PreToolUse": [
                    { "hooks": [ { "type": "command", "command": "echo unrelated" } ] }
                ]
            }
        });
        std::fs::write(
            project.join(".claude").join("settings.json"),
            serde_json::to_string_pretty(&initial).unwrap(),
        )
        .unwrap();

        // Run twice — must converge (idempotent).
        ensure_reconciler_hook(&project).unwrap();
        ensure_reconciler_hook(&project).unwrap();

        let s = read_settings(&project);
        // Unrelated settings preserved.
        assert_eq!(s["enabledPlugins"]["understand-anything@understand-anything"], serde_json::json!(true));
        // The unrelated PreToolUse hook is kept; the Tiki lock hook (#314) is
        // added beside it once.
        let pre = s["hooks"]["PreToolUse"].as_array().unwrap();
        assert_eq!(pre.len(), 2);
        assert_eq!(pre[0]["hooks"][0]["command"], "echo unrelated");
        assert_eq!(pre[1]["hooks"][0]["command"], "node .claude/tiki/scripts/lock-hook.mjs");
        // Exactly one reconcile group per event (old path removed, no duplicate).
        assert_eq!(reconcile_groups(&s, "Stop"), 1);
        assert_eq!(reconcile_groups(&s, "SubagentStop"), 1);
        // New canonical path is what's present.
        let cmd = s["hooks"]["Stop"][0]["hooks"][0]["command"].as_str().unwrap();
        assert_eq!(cmd, "node .claude/tiki/scripts/reconcile-state.mjs --quiet --detect-drops");

        std::fs::remove_dir_all(&project).ok();
    }

    #[test]
    fn ensure_reconciler_hook_creates_settings_when_absent() {
        let project = temp_project("absent");
        ensure_reconciler_hook(&project).unwrap();
        let s = read_settings(&project);
        assert_eq!(reconcile_groups(&s, "Stop"), 1);
        assert_eq!(reconcile_groups(&s, "SubagentStop"), 1);
        std::fs::remove_dir_all(&project).ok();
    }

    /// #303: the legacy list parses out of the embedded legacy-files.mjs, names
    /// the v1 readers of state/current.json, and never names a current command.
    #[test]
    fn legacy_command_names_parse_from_the_embedded_script() {
        let names = legacy_command_names();
        for n in ["state", "whats-next", "resume", "pause", "heal", "release-yolo"] {
            assert!(names.iter().any(|x| x == n), "{n} must be on the legacy list");
        }
        let current = current_command_names();
        assert!(current.iter().any(|c| c == "get"), "current set must be embedded");
        for n in &names {
            assert!(!current.contains(n), "{n} is current and must not be on the legacy list");
            assert!(!n.contains('\'') && !n.contains(','), "unparsed name: {n}");
        }
    }

    /// #303: the desktop installer removes v1 command files and keeps the
    /// user's own files.
    #[test]
    fn install_framework_removes_legacy_commands_and_keeps_user_files() {
        let project = temp_project("legacy-install");
        let cmds = project.join(".claude").join("commands").join("tiki");
        std::fs::create_dir_all(&cmds).unwrap();
        for f in ["state.md", "Whats-Next.md", "my-own.md", "notes.txt"] {
            std::fs::write(cmds.join(f), "x").unwrap();
        }
        install_framework_inner(&project, "9.9.9").unwrap();
        let mut left: Vec<String> = std::fs::read_dir(&cmds)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        left.sort();
        assert!(!left.contains(&"state.md".to_string()));
        assert!(!left.contains(&"Whats-Next.md".to_string()));
        assert!(left.contains(&"my-own.md".to_string()), "user file must survive");
        assert!(left.contains(&"notes.txt".to_string()));
        assert!(left.contains(&"get.md".to_string()), "current commands installed");
        std::fs::remove_dir_all(&project).ok();
    }

    /// #303 doctor check + #306 findings read, through `tiki_doctor`.
    #[test]
    fn tiki_doctor_reports_legacy_artifacts_and_workflow_findings() {
        let project = temp_project("doctor-legacy");
        let cmds = project.join(".claude").join("commands").join("tiki");
        std::fs::create_dir_all(&cmds).unwrap();
        for f in ["resume.md", "get.md", "mine.md"] {
            std::fs::write(cmds.join(f), "x").unwrap();
        }
        let tiki = project.join(".tiki");
        std::fs::create_dir_all(tiki.join("state")).unwrap();
        std::fs::write(tiki.join("state").join("current.json"), "{}").unwrap();
        std::fs::create_dir_all(tiki.join("insights")).unwrap();
        let lines = [
            r#"{"ts":"2026-12-01T00:00:00Z","kind":"dropped-step","command":"execute","workId":"issue:7","expected":["EXECUTE"],"detail":"no step call"}"#,
            "{torn",
            r#"{"ts":"2026-12-02T00:00:00Z","kind":"step-rejected","workId":"issue:8","step":"SHIP","detail":"illegal"}"#,
        ];
        std::fs::write(tiki.join("insights").join("findings.ndjson"), lines.join("\n")).unwrap();

        let report = tiki_doctor(Some(tiki.to_string_lossy().to_string())).unwrap();
        assert_eq!(
            report.legacy_artifacts,
            LegacyArtifacts {
                legacy_command_files: vec![".claude/commands/tiki/resume.md".to_string()],
                orphaned_state_view: true,
            }
        );
        let wf = &report.workflow_findings;
        assert_eq!(wf.total, 2, "the torn line is skipped");
        assert_eq!(wf.by_kind.get("dropped-step"), Some(&1));
        assert_eq!(wf.by_kind.get("step-rejected"), Some(&1));
        assert_eq!(wf.recent[0].kind, "step-rejected", "newest first");
        assert_eq!(wf.recent[0].step.as_deref(), Some("SHIP"));
        assert_eq!(wf.recent[1].command.as_deref(), Some("execute"));
        assert_eq!(wf.recent[1].work_id.as_deref(), Some("issue:7"));
        assert_eq!(wf.recent[1].step.as_deref(), Some("EXECUTE"));

        // A clean project reports nothing.
        let clean = temp_project("doctor-legacy-clean");
        let clean_tiki = clean.join(".tiki");
        std::fs::create_dir_all(&clean_tiki).unwrap();
        let r = tiki_doctor(Some(clean_tiki.to_string_lossy().to_string())).unwrap();
        assert_eq!(r.legacy_artifacts, LegacyArtifacts::default());
        assert_eq!(r.workflow_findings, WorkflowFindings::default());
        std::fs::remove_dir_all(&project).ok();
        std::fs::remove_dir_all(&clean).ok();
    }

    /// #306 loose end: the desktop installer registers the same three hooks as
    /// install.js, with the same commands as this repo's own settings.json.
    #[test]
    fn ensure_reconciler_hook_registers_prompt_hook_and_drop_detection() {
        let project = temp_project("hooks306");
        let initial = serde_json::json!({
            "hooks": {
                "UserPromptSubmit": [
                    { "hooks": [ { "type": "command", "command": "node old/prompt-hook.mjs" } ] },
                    { "hooks": [ { "type": "command", "command": "echo mine" } ] }
                ]
            }
        });
        std::fs::write(
            project.join(".claude").join("settings.json"),
            serde_json::to_string_pretty(&initial).unwrap(),
        )
        .unwrap();
        ensure_reconciler_hook(&project).unwrap();
        ensure_reconciler_hook(&project).unwrap();
        let s = read_settings(&project);

        let commands = |event: &str| -> Vec<String> {
            s["hooks"][event]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|g| g["hooks"].as_array().cloned().unwrap_or_default())
                .filter_map(|h| h["command"].as_str().map(String::from))
                .collect()
        };
        assert_eq!(
            commands("UserPromptSubmit"),
            vec!["echo mine", "node .claude/tiki/scripts/prompt-hook.mjs"],
            "old prompt-hook path replaced, the user's own hook kept"
        );
        assert_eq!(
            commands("Stop"),
            vec!["node .claude/tiki/scripts/reconcile-state.mjs --quiet --detect-drops"]
        );
        assert_eq!(
            commands("SubagentStop"),
            vec!["node .claude/tiki/scripts/reconcile-state.mjs --quiet"]
        );
        // #314: the test-lock hook is registered once, scoped to the
        // file-editing tools.
        assert_eq!(
            commands("PreToolUse"),
            vec!["node .claude/tiki/scripts/lock-hook.mjs"]
        );
        assert_eq!(
            s["hooks"]["PreToolUse"][0]["matcher"].as_str(),
            Some("Edit|Write|MultiEdit|NotebookEdit")
        );
        std::fs::remove_dir_all(&project).ok();
    }

    /// The installer's hook table matches the repo's own `.claude/settings.json`,
    /// which install.js writes (and its test pins to HOOK_COMMANDS).
    #[test]
    fn tiki_hooks_match_the_repo_settings_json() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("..")
            .join(".claude")
            .join("settings.json");
        let s: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        for (event, cmd, _, matcher) in TIKI_HOOKS {
            let groups = s["hooks"][event]
                .as_array()
                .unwrap_or_else(|| panic!("settings.json lacks {event}"));
            let group = groups
                .iter()
                .find(|g| {
                    g["hooks"]
                        .as_array()
                        .map(|inner| inner.iter().any(|h| h["command"].as_str() == Some(cmd)))
                        .unwrap_or(false)
                })
                .unwrap_or_else(|| panic!("{event}: settings.json must run `{cmd}`"));
            assert_eq!(
                group["matcher"].as_str(),
                matcher,
                "{event}: settings.json matcher must match TIKI_HOOKS"
            );
        }
    }

    /// Build a temp `.tiki` dir with one active release under `releases/` and one
    /// under `releases/archive/`, then return its path.
    fn temp_tiki_with_releases(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tiki = std::env::temp_dir().join(format!("tiki-rel-{}-{}", tag, nanos));
        let releases = tiki.join("releases");
        let archive = releases.join("archive");
        std::fs::create_dir_all(&archive).unwrap();

        // Note: the archived file deliberately still says "status":"active" —
        // this mirrors the real ship teardown, which `mv`s without flipping status.
        let live = serde_json::json!({
            "version": "v9.9.9",
            "status": "active",
            "issues": [],
            "createdAt": "2026-01-01T00:00:00.000Z"
        });
        let shipped = serde_json::json!({
            "version": "v9.9.8",
            "status": "active",
            "issues": [],
            "createdAt": "2026-01-01T00:00:00.000Z"
        });
        std::fs::write(releases.join("v9.9.9.json"), live.to_string()).unwrap();
        std::fs::write(archive.join("v9.9.8.json"), shipped.to_string()).unwrap();
        tiki
    }

    #[test]
    fn load_tiki_releases_marks_archived_by_location_not_status() {
        let tiki = temp_tiki_with_releases("archived");
        let tiki_str = tiki.to_string_lossy().to_string();

        // include_archived = true: both releases load; archived flag tracks the
        // file LOCATION, not the (stale) status field.
        let with_archive = load_tiki_releases(Some(tiki_str.clone()), Some(true)).unwrap();
        let live = with_archive.iter().find(|r| r.version == "v9.9.9").unwrap();
        let shipped = with_archive.iter().find(|r| r.version == "v9.9.8").unwrap();
        assert!(!live.archived, "top-level release must not be archived");
        assert!(shipped.archived, "archive/ release must be archived even though its status says active");
        assert_eq!(shipped.status, crate::state::TikiReleaseStatus::Active);

        // include_archived = false (the #142 sidebar behavior): archive entry hidden.
        let without_archive = load_tiki_releases(Some(tiki_str), Some(false)).unwrap();
        assert!(without_archive.iter().all(|r| r.version != "v9.9.8"));
        assert!(without_archive.iter().any(|r| r.version == "v9.9.9"));

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// REGRESSION GUARD for the #255/#258 bug class — and the one test the prior
    /// two structurally could NOT catch.
    ///
    /// The desktop derives a release's "completed" badge from `TikiRelease.archived`
    /// (the on-disk `status` stays stale "active" after the ship teardown). Tauri
    /// serializes IPC command return values with this struct's derived `Serialize`,
    /// so if `archived` is ever marked `skip_serializing` again it vanishes from the
    /// payload, the frontend reads `undefined`, and every shipped release shows a
    /// stale "active" badge.
    ///
    /// `load_tiki_releases_marks_archived_by_location_not_status` only inspects the
    /// in-memory Rust struct (before serialization), so it cannot see an IPC-strip.
    /// This test exercises the actual wire format: serialize, then assert the key
    /// survives. If this fails, the desktop's release status tracking is broken even
    /// when every other test is green — do not "fix" it by relaxing the assertion.
    #[test]
    fn tiki_release_archived_survives_serialization() {
        let release = TikiRelease {
            version: "v1.2.3".to_string(),
            name: None,
            // Archived files keep a stale "active" status — `archived` is the only
            // reliable completed-signal the frontend has.
            status: crate::state::TikiReleaseStatus::Active,
            issues: vec![],
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: None,
            archived: true,
        };

        let value = serde_json::to_value(&release).expect("TikiRelease must serialize");
        assert_eq!(
            value.get("archived").and_then(|v| v.as_bool()),
            Some(true),
            "`archived` must be present in the serialized TikiRelease so it crosses \
             the Tauri IPC boundary to the frontend — the stale `status` field must \
             not become the only completed-signal the UI receives (#255/#258)"
        );
    }

    #[test]
    fn read_release_changelog_reads_top_level_then_archive_else_none() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tiki = std::env::temp_dir().join(format!("tiki-changelog-{}", nanos));
        let releases = tiki.join("releases");
        let archive = releases.join("archive");
        std::fs::create_dir_all(&archive).unwrap();
        std::fs::write(releases.join("v1.0.0-changelog.md"), "# v1.0.0\nlive notes").unwrap();
        std::fs::write(archive.join("v0.9.0-changelog.md"), "# v0.9.0\narchived notes").unwrap();
        let tiki_str = tiki.to_string_lossy().to_string();

        // Top-level changelog.
        let live = read_release_changelog("v1.0.0".to_string(), Some(tiki_str.clone())).unwrap();
        assert_eq!(live.as_deref(), Some("# v1.0.0\nlive notes"));
        // Archive fallback.
        let arch = read_release_changelog("v0.9.0".to_string(), Some(tiki_str.clone())).unwrap();
        assert_eq!(arch.as_deref(), Some("# v0.9.0\narchived notes"));
        // Missing changelog is Ok(None), not an error.
        let missing = read_release_changelog("v9.9.9".to_string(), Some(tiki_str)).unwrap();
        assert!(missing.is_none());

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// #266: once an issue ships its plan is moved to `plans/archive/`, so a
    /// lookup that only checked `plans/` returned None and the dependency-graph
    /// success-criteria panel went empty. `get_plan` must fall back to the
    /// archive (active plan wins when both exist).
    #[test]
    fn get_plan_falls_back_to_archive_for_shipped_issues() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tiki = std::env::temp_dir().join(format!("tiki-getplan-{}", nanos));
        let plans = tiki.join("plans");
        let archive = plans.join("archive");
        std::fs::create_dir_all(&archive).unwrap();
        let tiki_str = tiki.to_string_lossy().to_string();

        let archived = serde_json::json!({
            "createdAt": "2026-01-01T00:00:00.000Z",
            "successCriteria": [{ "id": "SC-ARCHIVE", "description": "from archive" }],
            "phases": []
        });
        std::fs::write(archive.join("issue-42.json"), archived.to_string()).unwrap();

        // No active plan: get_plan reaches into archive/.
        let plan = get_plan(42, Some(tiki_str.clone()))
            .unwrap()
            .expect("archived plan must be returned when no active plan exists");
        assert_eq!(
            plan.success_criteria.as_ref().unwrap()[0].id,
            "SC-ARCHIVE",
            "must read the archived plan's criteria"
        );

        // Active plan wins when both exist (the live one is authoritative).
        let active = serde_json::json!({
            "createdAt": "2026-01-02T00:00:00.000Z",
            "successCriteria": [{ "id": "SC-ACTIVE", "description": "from active" }],
            "phases": []
        });
        std::fs::write(plans.join("issue-42.json"), active.to_string()).unwrap();
        let plan = get_plan(42, Some(tiki_str.clone())).unwrap().unwrap();
        assert_eq!(
            plan.success_criteria.as_ref().unwrap()[0].id,
            "SC-ACTIVE",
            "active plan must take precedence over the archived copy"
        );

        // Neither present: Ok(None), not an error.
        let none = get_plan(999, Some(tiki_str)).unwrap();
        assert!(none.is_none(), "missing plan in both locations is Ok(None)");

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// Phase 1 (SC1): tiki_doctor returns Ok for a valid `.tiki` and reports the
    /// framework version, state validity, schemaVersion, and activeWork count.
    /// The release/hook fields are populated in later phases.
    #[test]
    fn tiki_doctor_reports_framework_and_state_for_valid_tiki() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tiki = std::env::temp_dir().join(format!("tiki-doctor-basic-{}", nanos));
        std::fs::create_dir_all(&tiki).unwrap();
        std::fs::write(tiki.join(".framework-version"), "9.9.9\n").unwrap();
        let state = serde_json::json!({
            "schemaVersion": 1,
            "activeWork": {}
        });
        std::fs::write(tiki.join("state.json"), state.to_string()).unwrap();

        let report = tiki_doctor(Some(tiki.to_string_lossy().to_string())).unwrap();
        assert_eq!(report.framework_version.as_deref(), Some("9.9.9"));
        assert!(report.state_valid, "valid state.json must parse");
        assert_eq!(report.schema_version, Some(1));
        assert_eq!(report.active_work_count, 0);

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// Phase 2 (SC2): an `archive/` release whose JSON says `status:"active"` is
    /// reported with `archived_but_active = true`; the top-level release is not.
    #[test]
    fn tiki_doctor_flags_archived_but_active_release() {
        let tiki = temp_tiki_with_releases("doctor-archived");
        let report = tiki_doctor(Some(tiki.to_string_lossy().to_string())).unwrap();

        let shipped = report
            .release_checks
            .iter()
            .find(|c| c.version == "v9.9.8")
            .expect("archived release must appear in release_checks");
        assert_eq!(shipped.location, "archive");
        assert_eq!(shipped.status, "active");
        assert!(
            shipped.archived_but_active,
            "an archive/ file with status active must be flagged archived_but_active"
        );

        let live = report
            .release_checks
            .iter()
            .find(|c| c.version == "v9.9.9")
            .expect("top-level release must appear in release_checks");
        assert_eq!(live.location, "active");
        assert!(
            !live.archived_but_active,
            "a top-level release must not be flagged archived_but_active"
        );

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// #281: build a `<tiki>/plans/archive/` fixture with archived plans and
    /// return its path. The plans exercise the visual-SC heuristic:
    ///  - issue-10: an unverified SC whose description is visual ("renders") → included
    ///  - issue-20: an unverified SC that is non-visual ("reconciler advances") → excluded
    ///  - issue-30: a visual SC but verified:true → excluded
    ///
    /// issue-10 also carries a SECOND visual unverified SC so we can pin (issue,id)
    /// ordering within a file.
    ///
    /// #301 recency cutoff coverage: issues 10/20/30 carry a fresh `createdAt`
    /// (so 20/30 stay exclusions of the HEURISTIC, not the cutoff), while two
    /// extra visual+unverified plans exist only to be aged out:
    ///  - issue-40: `createdAt` far in the past → excluded by the cutoff
    ///  - issue-50: NO timestamps at all → excluded by the cutoff
    fn temp_tiki_unverified_sc_fixture(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tiki = std::env::temp_dir().join(format!("tiki-unverified-sc-{}-{}", tag, nanos));
        let archive = tiki.join("plans").join("archive");
        std::fs::create_dir_all(&archive).unwrap();
        let recent = chrono::Utc::now().to_rfc3339();

        // (a) visual + unverified + recent → INCLUDED. Two SCs so ordering is
        // checkable; listed SC2-before-SC1 in the file to confirm we sort by id.
        let issue_10 = serde_json::json!({
            "createdAt": recent,
            "successCriteria": [
                { "id": "SC2", "category": "visual", "description": "the panel renders correctly", "verified": false },
                { "id": "SC1", "category": "functionality", "description": "the badge renders correctly", "verified": false }
            ],
            "phases": []
        });
        // (b) unverified but NON-visual → EXCLUDED (heuristic).
        let issue_20 = serde_json::json!({
            "createdAt": recent,
            "successCriteria": [
                { "id": "SC1", "category": "functionality", "description": "the reconciler advances state from artifacts", "verified": false }
            ],
            "phases": []
        });
        // (c) visual but verified:true → EXCLUDED (heuristic).
        let issue_30 = serde_json::json!({
            "createdAt": recent,
            "successCriteria": [
                { "id": "SC1", "category": "visual", "description": "the layout looks right", "verified": true }
            ],
            "phases": []
        });
        // (d) visual + unverified but ANCIENT → EXCLUDED (#301 cutoff). The
        // newest timestamp is a phase completedAt, still far outside the window.
        let issue_40 = serde_json::json!({
            "createdAt": "2024-01-01T00:00:00.000Z",
            "successCriteria": [
                { "id": "SC1", "category": "visual", "description": "the ancient panel renders correctly", "verified": false }
            ],
            "phases": [
                { "number": 1, "title": "p1", "status": "completed", "completedAt": "2024-02-01T00:00:00.000Z" }
            ]
        });
        // (e) visual + unverified but NO timestamps → EXCLUDED (#301 cutoff
        // treats timestampless plans as ancient).
        let issue_50 = serde_json::json!({
            "successCriteria": [
                { "id": "SC1", "category": "visual", "description": "the timestampless badge renders", "verified": false }
            ],
            "phases": []
        });
        std::fs::write(archive.join("issue-10.json"), issue_10.to_string()).unwrap();
        std::fs::write(archive.join("issue-20.json"), issue_20.to_string()).unwrap();
        std::fs::write(archive.join("issue-30.json"), issue_30.to_string()).unwrap();
        std::fs::write(archive.join("issue-40.json"), issue_40.to_string()).unwrap();
        std::fs::write(archive.join("issue-50.json"), issue_50.to_string()).unwrap();
        tiki
    }

    /// #281 (SC1/SC4): `tiki_doctor` surfaces only the unverified visual/manual SCs
    /// from archived plans, sorted by (issue, id). Non-visual unverified SCs and
    /// verified visual SCs are excluded; the issue number is parsed from the
    /// `issue-N.json` filename. #301: plans outside the recency window (issue-40
    /// ancient, issue-50 timestampless) are excluded by the cutoff even though
    /// their SCs are visual and unverified — the `all(issue == 10)` assertion
    /// pins both exclusions.
    #[test]
    fn tiki_doctor_surfaces_unverified_visual_criteria() {
        let tiki = temp_tiki_unverified_sc_fixture("doctor");
        let report = tiki_doctor(Some(tiki.to_string_lossy().to_string())).unwrap();

        let pending = &report.unverified_shipped_criteria;
        // Exactly the two visual unverified SCs from issue-10 — issue-20 (non-visual)
        // and issue-30 (verified) are excluded.
        assert_eq!(
            pending.len(),
            2,
            "only the two visual unverified SCs from issue-10 should surface, got: {:?}",
            pending
        );
        // Sorted by (issue, id): SC1 before SC2 even though the file lists SC2 first.
        assert_eq!(pending[0].issue, 10);
        assert_eq!(pending[0].id, "SC1");
        assert_eq!(pending[0].description, "the badge renders correctly");
        assert_eq!(pending[1].issue, 10);
        assert_eq!(pending[1].id, "SC2");
        assert_eq!(pending[1].description, "the panel renders correctly");
        // Defensive: nothing from the excluded plans leaked in — neither the
        // heuristic exclusions (20, 30) nor the #301 cutoff exclusions (40, 50).
        assert!(
            pending.iter().all(|c| c.issue == 10),
            "no criteria from the non-visual, verified, ancient, or timestampless plans should appear"
        );

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// #301 (SC4): the recency cutoff building blocks. `plan_newest_timestamp`
    /// picks the lexicographic max across auditedAt/createdAt/phase timestamps
    /// and returns None for a timestampless plan; `within_unverified_sc_window`
    /// accepts a fresh timestamp and rejects ancient/None/garbage.
    #[test]
    fn unverified_sc_cutoff_window_and_newest_timestamp() {
        let plan = serde_json::json!({
            "createdAt": "2026-01-01T00:00:00.000Z",
            "auditedAt": "2026-01-02T00:00:00.000Z",
            "phases": [
                { "number": 1, "title": "p", "status": "completed",
                  "startedAt": "2026-01-03T00:00:00.000Z", "completedAt": "2026-01-04T00:00:00.000Z" }
            ]
        });
        assert_eq!(
            plan_newest_timestamp(&plan).as_deref(),
            Some("2026-01-04T00:00:00.000Z"),
            "newest timestamp must be the max across all timestamp fields"
        );
        assert_eq!(
            plan_newest_timestamp(&serde_json::json!({ "phases": [] })),
            None,
            "a timestampless plan yields None"
        );

        let fresh = chrono::Utc::now().to_rfc3339();
        assert!(within_unverified_sc_window(Some(&fresh)), "a fresh timestamp is in-window");
        assert!(
            !within_unverified_sc_window(Some("2024-01-01T00:00:00.000Z")),
            "an ancient timestamp is out of the window"
        );
        assert!(!within_unverified_sc_window(None), "no timestamp = out of the window");
        assert!(
            !within_unverified_sc_window(Some("not-a-date")),
            "garbage timestamps are out of the window"
        );
    }

    /// #281 / #259 round-trip discipline: a `DiagnosticsReport` serializes with the
    /// `unverifiedShippedCriteria` key (camelCase) as an array, and each entry uses
    /// the camelCase `{issue, id, description}` shape the frontend mirrors. If the
    /// key is dropped/renamed at the IPC boundary the desktop reads `undefined`.
    #[test]
    fn diagnostics_report_serializes_unverified_shipped_criteria_key() {
        let tiki = temp_tiki_unverified_sc_fixture("serialize");
        let report = tiki_doctor(Some(tiki.to_string_lossy().to_string())).unwrap();
        let value = serde_json::to_value(&report).expect("DiagnosticsReport must serialize");

        let arr = value
            .get("unverifiedShippedCriteria")
            .expect("unverifiedShippedCriteria key must be present in the IPC payload")
            .as_array()
            .expect("unverifiedShippedCriteria must serialize as an array");
        assert_eq!(arr.len(), 2, "the fixture's two visual unverified SCs must serialize");
        let first = &arr[0];
        assert_eq!(first.get("issue").and_then(|v| v.as_u64()), Some(10));
        assert_eq!(first.get("id").and_then(|v| v.as_str()), Some("SC1"));
        assert!(
            first.get("description").and_then(|v| v.as_str()).is_some(),
            "each entry must carry a description field"
        );

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// #276: `normalize_archived_releases` rewrites ONLY the stale-active archived
    /// def to `status:"shipped"`, returns the count fixed, and leaves the
    /// already-shipped archived def + the active-location def untouched (preserving
    /// their other fields). Location-derived completion is unaffected; this only
    /// reconciles the cosmetic on-disk `status`.
    fn temp_tiki_normalize_fixture(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tiki = std::env::temp_dir().join(format!("tiki-normalize-{}-{}", tag, nanos));
        let releases = tiki.join("releases");
        let archive = releases.join("archive");
        std::fs::create_dir_all(&archive).unwrap();

        // Stale-active archived def (the residue to fix) — note extra fields to
        // confirm they survive the rewrite.
        let stale = serde_json::json!({
            "version": "v9.9.8",
            "status": "active",
            "issues": [101, 102],
            "createdAt": "2026-01-01T00:00:00.000Z"
        });
        // Already-shipped archived def — must be left byte-equivalent.
        let shipped = serde_json::json!({
            "version": "v9.9.7",
            "status": "shipped",
            "issues": [103],
            "createdAt": "2026-01-01T00:00:00.000Z"
        });
        // Active-location def — must NOT be touched (it's a live release).
        let live = serde_json::json!({
            "version": "v9.9.9",
            "status": "active",
            "issues": [104],
            "createdAt": "2026-01-01T00:00:00.000Z"
        });
        std::fs::write(archive.join("v9.9.8.json"), stale.to_string()).unwrap();
        std::fs::write(archive.join("v9.9.7.json"), shipped.to_string()).unwrap();
        std::fs::write(releases.join("v9.9.9.json"), live.to_string()).unwrap();
        tiki
    }

    #[test]
    fn normalize_archived_releases_fixes_only_stale_active_archived_defs() {
        let tiki = temp_tiki_normalize_fixture("fix");
        let tiki_str = tiki.to_string_lossy().to_string();

        let archive = tiki.join("releases").join("archive");
        let live_path = tiki.join("releases").join("v9.9.9.json");
        let shipped_before = std::fs::read_to_string(archive.join("v9.9.7.json")).unwrap();
        let live_before = std::fs::read_to_string(&live_path).unwrap();

        let count = normalize_archived_releases(Some(tiki_str)).unwrap();
        assert_eq!(count, 1, "only the one stale-active archived def is fixed");

        // The stale def is now shipped AND kept its other fields.
        let stale_after: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(archive.join("v9.9.8.json")).unwrap())
                .unwrap();
        assert_eq!(stale_after["status"], "shipped");
        assert_eq!(stale_after["version"], "v9.9.8");
        assert_eq!(stale_after["issues"], serde_json::json!([101, 102]));
        assert_eq!(stale_after["createdAt"], "2026-01-01T00:00:00.000Z");

        // The already-shipped archived def is untouched (byte-equivalent).
        let shipped_after = std::fs::read_to_string(archive.join("v9.9.7.json")).unwrap();
        assert_eq!(shipped_after, shipped_before, "shipped archived def must be untouched");

        // The active-location def is untouched (byte-equivalent) — still active.
        let live_after = std::fs::read_to_string(&live_path).unwrap();
        assert_eq!(live_after, live_before, "active-location def must not be touched");

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// Phase 2 (SC3): a `recentReleases` entry with no matching JSON file appears in
    /// `recent_releases_missing_json`; one with a JSON file does not.
    #[test]
    fn tiki_doctor_reports_recent_release_missing_json() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tiki = std::env::temp_dir().join(format!("tiki-doctor-missing-{}", nanos));
        let releases = tiki.join("releases");
        std::fs::create_dir_all(&releases).unwrap();
        // v1.0.0 has a JSON on disk; v0.9.0 is in history but has NO JSON file.
        std::fs::write(
            releases.join("v1.0.0.json"),
            serde_json::json!({
                "version": "v1.0.0", "status": "active", "issues": [],
                "createdAt": "2026-01-01T00:00:00Z"
            })
            .to_string(),
        )
        .unwrap();
        let state = serde_json::json!({
            "schemaVersion": 1,
            "activeWork": {},
            "history": {
                "recentReleases": [
                    { "version": "v1.0.0", "completedAt": "2026-01-01T00:00:00Z" },
                    { "version": "v0.9.0", "completedAt": "2026-01-01T00:00:00Z" }
                ]
            }
        });
        std::fs::write(tiki.join("state.json"), state.to_string()).unwrap();

        let report = tiki_doctor(Some(tiki.to_string_lossy().to_string())).unwrap();
        assert!(
            report
                .recent_releases_missing_json
                .contains(&"v0.9.0".to_string()),
            "v0.9.0 is in history with no JSON and must be reported, got {:?}",
            report.recent_releases_missing_json
        );
        assert!(
            !report
                .recent_releases_missing_json
                .contains(&"v1.0.0".to_string()),
            "v1.0.0 has a JSON file and must not be reported"
        );

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// #301 (SC3): a changelog-only ghost release — `{v}-changelog.md` exists but
    /// there is no def in `releases/` or `releases/archive/` and the version is
    /// absent from history (the v0.7.4 case) — is reported by the widened
    /// missing-json check. A changelog whose def DOES exist is not reported.
    #[test]
    fn tiki_doctor_reports_changelog_only_ghost_release() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tiki = std::env::temp_dir().join(format!("tiki-doctor-ghost-{}", nanos));
        let releases = tiki.join("releases");
        let archive = releases.join("archive");
        std::fs::create_dir_all(&archive).unwrap();
        // Ghost: changelog only, absent from history, no def anywhere.
        std::fs::write(releases.join("v0.7.4-changelog.md"), "# v0.7.4\nghost").unwrap();
        // Healthy: changelog + archived def.
        std::fs::write(releases.join("v0.7.5-changelog.md"), "# v0.7.5\nfine").unwrap();
        std::fs::write(
            archive.join("v0.7.5.json"),
            serde_json::json!({
                "version": "v0.7.5", "status": "shipped", "issues": [],
                "createdAt": "2026-01-01T00:00:00Z"
            })
            .to_string(),
        )
        .unwrap();
        // History deliberately does NOT mention v0.7.4 — that's what made it
        // invisible to the original history-only check.
        std::fs::write(
            tiki.join("state.json"),
            serde_json::json!({ "schemaVersion": 1, "activeWork": {}, "history": {} }).to_string(),
        )
        .unwrap();

        let report = tiki_doctor(Some(tiki.to_string_lossy().to_string())).unwrap();
        assert!(
            report.recent_releases_missing_json.contains(&"v0.7.4".to_string()),
            "a changelog-only ghost must be reported, got {:?}",
            report.recent_releases_missing_json
        );
        assert!(
            !report.recent_releases_missing_json.contains(&"v0.7.5".to_string()),
            "a changelog whose def exists must not be reported"
        );

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// #301: fixture for the stale-active-plan checks. Four ACTIVE-location plans:
    ///  - issue-50: finished (in history.recentIssues), not live → FLAGGED
    ///  - issue-60: in activeWork as a live issue entry (executing) → excluded
    ///  - issue-70: child of the executing release in activeWork (also finished
    ///    per history.recentReleases issues — the release-mid-flight case) → excluded
    ///  - issue-80: not in history at all → excluded (no local evidence it finished)
    ///
    /// Plus plans/archive/issue-90.json to prove archive/ is never scanned.
    fn temp_tiki_stale_plans_fixture(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tiki = std::env::temp_dir().join(format!("tiki-stale-plans-{}-{}", tag, nanos));
        let plans = tiki.join("plans");
        let archive = plans.join("archive");
        std::fs::create_dir_all(&archive).unwrap();

        let plan = |phase_status: &str| {
            serde_json::json!({
                "createdAt": "2026-05-01T00:00:00.000Z",
                "auditedAt": "2026-05-02T00:00:00.000Z",
                "phases": [
                    { "number": 1, "title": "p1", "status": phase_status,
                      "completedAt": "2026-05-03T00:00:00.000Z" }
                ]
            })
        };
        std::fs::write(plans.join("issue-50.json"), plan("executing").to_string()).unwrap();
        std::fs::write(plans.join("issue-60.json"), plan("executing").to_string()).unwrap();
        std::fs::write(plans.join("issue-70.json"), plan("completed").to_string()).unwrap();
        std::fs::write(plans.join("issue-80.json"), plan("pending").to_string()).unwrap();
        std::fs::write(archive.join("issue-90.json"), plan("completed").to_string()).unwrap();

        let state = serde_json::json!({
            "schemaVersion": 1,
            "activeWork": {
                "issue:60": {
                    "type": "issue",
                    "issue": { "number": 60, "title": "live work" },
                    "status": "executing",
                    "createdAt": "2026-05-01T00:00:00.000Z"
                },
                "release:v9.9.9": {
                    "type": "release",
                    "release": { "version": "v9.9.9", "issues": [70, 71] },
                    "status": "executing",
                    "createdAt": "2026-05-01T00:00:00.000Z"
                }
            },
            "history": {
                "recentIssues": [
                    { "number": 50, "completedAt": "2026-05-03T00:00:00.000Z" },
                    { "number": 90, "completedAt": "2026-05-03T00:00:00.000Z" }
                ],
                "recentReleases": [
                    { "version": "v9.9.8", "issues": [70], "completedAt": "2026-05-03T00:00:00.000Z" }
                ]
            }
        });
        std::fs::write(tiki.join("state.json"), state.to_string()).unwrap();
        tiki
    }

    /// #301 (SC2): `tiki_doctor` flags exactly the active-location plan whose
    /// issue finished per history — NEVER a plan whose issue is currently in
    /// activeWork (live issue entry OR a running release's child), never a plan
    /// with no history evidence, and never anything under plans/archive/.
    #[test]
    fn tiki_doctor_flags_stale_active_plans_with_activework_exclusions() {
        let tiki = temp_tiki_stale_plans_fixture("doctor");
        let report = tiki_doctor(Some(tiki.to_string_lossy().to_string())).unwrap();

        assert_eq!(
            report.stale_active_plans.len(),
            1,
            "only issue-50 is stale, got {:?}",
            report.stale_active_plans
        );
        let stale = &report.stale_active_plans[0];
        assert_eq!(stale.issue, 50);
        assert_eq!(stale.plan_path, "plans/issue-50.json");
        assert_eq!(
            stale.newest_timestamp.as_deref(),
            Some("2026-05-03T00:00:00.000Z"),
            "newest timestamp is the phase completedAt"
        );

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// #301 / #259 round-trip discipline: `staleActivePlans` crosses the IPC
    /// boundary in camelCase with the `{issue, planPath, newestTimestamp}` shape
    /// the frontend mirrors. If the key is dropped/renamed the panel silently
    /// reads `undefined`.
    #[test]
    fn diagnostics_report_serializes_stale_active_plans_key() {
        let tiki = temp_tiki_stale_plans_fixture("serialize");
        let report = tiki_doctor(Some(tiki.to_string_lossy().to_string())).unwrap();
        let value = serde_json::to_value(&report).expect("DiagnosticsReport must serialize");

        let arr = value
            .get("staleActivePlans")
            .expect("staleActivePlans key must be present in the IPC payload")
            .as_array()
            .expect("staleActivePlans must serialize as an array");
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0].get("issue").and_then(|v| v.as_u64()), Some(50));
        assert_eq!(
            arr[0].get("planPath").and_then(|v| v.as_str()),
            Some("plans/issue-50.json")
        );
        assert!(
            arr[0].get("newestTimestamp").and_then(|v| v.as_str()).is_some(),
            "newestTimestamp must serialize in camelCase"
        );

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// #301 (SC2): `archive_stale_plans` moves exactly the doctor-flagged plan
    /// into `plans/archive/` with phase statuses normalized (executing →
    /// completed, mirroring the #300 migration), and leaves the excluded plans
    /// (live issue, running-release child, not-in-history) untouched in place.
    #[test]
    fn archive_stale_plans_moves_only_flagged_and_normalizes_phases() {
        let tiki = temp_tiki_stale_plans_fixture("fix");
        let tiki_str = tiki.to_string_lossy().to_string();
        let plans = tiki.join("plans");
        let archive = plans.join("archive");

        let moved = archive_stale_plans(Some(tiki_str.clone())).unwrap();
        assert_eq!(moved, 1, "only issue-50 is stale and gets archived");

        // issue-50: gone from active, present in archive, phases normalized.
        assert!(!plans.join("issue-50.json").exists(), "stale plan must leave plans/");
        let archived: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(archive.join("issue-50.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            archived["phases"][0]["status"], "completed",
            "an executing phase status is normalized to completed on archive"
        );
        assert_eq!(
            archived["createdAt"], "2026-05-01T00:00:00.000Z",
            "other fields survive the rewrite"
        );

        // Excluded plans stay in the active location.
        for n in [60, 70, 80] {
            assert!(
                plans.join(format!("issue-{}.json", n)).exists(),
                "issue-{} must not be archived",
                n
            );
        }

        // Idempotent: a second run finds nothing to move.
        assert_eq!(archive_stale_plans(Some(tiki_str)).unwrap(), 0);

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// #301: an archive-destination collision is skipped (never overwrite an
    /// existing archived copy) and the active copy is left untouched.
    #[test]
    fn archive_stale_plans_skips_existing_archive_destination() {
        let tiki = temp_tiki_stale_plans_fixture("collision");
        let plans = tiki.join("plans");
        let archive = plans.join("archive");
        std::fs::write(archive.join("issue-50.json"), "{\"phases\":[]}").unwrap();

        let moved = archive_stale_plans(Some(tiki.to_string_lossy().to_string())).unwrap();
        assert_eq!(moved, 0, "destination collision must be skipped, not overwritten");
        assert!(
            plans.join("issue-50.json").exists(),
            "the active copy stays when the archive already has the file"
        );
        assert_eq!(
            std::fs::read_to_string(archive.join("issue-50.json")).unwrap(),
            "{\"phases\":[]}",
            "the pre-existing archived copy is untouched"
        );

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// #301 (SC1): `archive_stale_release_defs` moves the completed-status def
    /// from active `releases/` into `releases/archive/` rewritten to
    /// `status:"shipped"` (other fields preserved), leaves the live
    /// `status:"active"` def untouched, and skips a def whose archive
    /// destination already exists.
    #[test]
    fn archive_stale_release_defs_moves_completed_defs_only() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tiki = std::env::temp_dir().join(format!("tiki-stale-defs-{}", nanos));
        let releases = tiki.join("releases");
        let archive = releases.join("archive");
        std::fs::create_dir_all(&archive).unwrap();

        // Stale: completed status sitting in the ACTIVE location (the #301 class).
        std::fs::write(
            releases.join("v9.9.6.json"),
            serde_json::json!({
                "version": "v9.9.6", "status": "completed",
                "issues": [{ "number": 1, "title": "one" }],
                "createdAt": "2026-01-01T00:00:00.000Z"
            })
            .to_string(),
        )
        .unwrap();
        // Live: active status — must never be touched.
        std::fs::write(
            releases.join("v9.9.9.json"),
            serde_json::json!({
                "version": "v9.9.9", "status": "active", "issues": [],
                "createdAt": "2026-01-01T00:00:00.000Z"
            })
            .to_string(),
        )
        .unwrap();
        // Collision: shipped status in active location BUT archive already has it.
        std::fs::write(
            releases.join("v9.9.5.json"),
            serde_json::json!({
                "version": "v9.9.5", "status": "shipped", "issues": [],
                "createdAt": "2026-01-01T00:00:00.000Z"
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(archive.join("v9.9.5.json"), "{\"version\":\"v9.9.5\"}").unwrap();

        let live_before = std::fs::read_to_string(releases.join("v9.9.9.json")).unwrap();
        let moved =
            archive_stale_release_defs(Some(tiki.to_string_lossy().to_string())).unwrap();
        assert_eq!(moved, 1, "only the collision-free stale def moves");

        // The stale def moved and now says shipped, other fields intact.
        assert!(!releases.join("v9.9.6.json").exists());
        let archived: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(archive.join("v9.9.6.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(archived["status"], "shipped");
        assert_eq!(archived["issues"][0]["number"], 1);

        // The live def is byte-identical.
        assert_eq!(
            std::fs::read_to_string(releases.join("v9.9.9.json")).unwrap(),
            live_before,
            "an active-status def must never be touched"
        );

        // The collision def stayed active-location; the archived copy is untouched.
        assert!(releases.join("v9.9.5.json").exists());
        assert_eq!(
            std::fs::read_to_string(archive.join("v9.9.5.json")).unwrap(),
            "{\"version\":\"v9.9.5\"}"
        );

        std::fs::remove_dir_all(&tiki).ok();
    }

    /// Phase 3 (SC4): reconciler_hook_installed is true when a Stop OR SubagentStop
    /// hook runs reconcile-state.mjs, and false for unrelated hooks or a missing file.
    #[test]
    fn reconciler_hook_installed_detects_stop_and_subagent_hooks() {
        let reconcile_cmd = "node .claude/tiki/scripts/reconcile-state.mjs --quiet";

        // Present under Stop.
        let p1 = temp_project("recon-stop");
        std::fs::write(
            p1.join(".claude").join("settings.json"),
            serde_json::json!({
                "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": reconcile_cmd } ] } ] }
            })
            .to_string(),
        )
        .unwrap();
        assert!(reconciler_hook_installed(&p1), "Stop reconcile hook must be detected");
        std::fs::remove_dir_all(&p1).ok();

        // Present under SubagentStop only.
        let p2 = temp_project("recon-subagent");
        std::fs::write(
            p2.join(".claude").join("settings.json"),
            serde_json::json!({
                "hooks": { "SubagentStop": [ { "hooks": [ { "type": "command", "command": reconcile_cmd } ] } ] }
            })
            .to_string(),
        )
        .unwrap();
        assert!(reconciler_hook_installed(&p2), "SubagentStop reconcile hook must be detected");
        std::fs::remove_dir_all(&p2).ok();

        // Unrelated hooks only -> false.
        let p3 = temp_project("recon-unrelated");
        std::fs::write(
            p3.join(".claude").join("settings.json"),
            serde_json::json!({
                "hooks": { "PreToolUse": [ { "hooks": [ { "type": "command", "command": "echo hi" } ] } ] }
            })
            .to_string(),
        )
        .unwrap();
        assert!(!reconciler_hook_installed(&p3), "unrelated hooks must not count");
        std::fs::remove_dir_all(&p3).ok();

        // Missing settings.json entirely -> false, no panic.
        let p4 = temp_project("recon-missing");
        assert!(
            !reconciler_hook_installed(&p4),
            "absent settings.json must yield false, not error"
        );
        std::fs::remove_dir_all(&p4).ok();
    }

    /// Creates `.claude/tiki/scripts/` under `project` with all four canonical
    /// scripts present (the healthy copy-install/script floor).
    fn write_canonical_scripts(project: &Path) {
        let scripts = project.join(".claude").join("tiki").join("scripts");
        std::fs::create_dir_all(&scripts).unwrap();
        for name in CANONICAL_TIKI_SCRIPTS {
            std::fs::write(scripts.join(name), "// stub").unwrap();
        }
    }

    /// #268 Fix B: with all four canonical scripts on disk, the unresolved
    /// list is empty.
    #[test]
    fn compute_unresolved_script_paths_empty_for_healthy_layout() {
        let project = temp_project("scripts-healthy");
        write_canonical_scripts(&project);

        let missing = compute_unresolved_script_paths(&project);
        assert!(
            missing.is_empty(),
            "all canonical scripts exist, expected empty, got {:?}",
            missing
        );
        std::fs::remove_dir_all(&project).ok();
    }

    /// #268 Fix B: a plugin-only layout (no `.claude/tiki/scripts/` at all)
    /// reports exactly the four canonical paths, sorted.
    #[test]
    fn compute_unresolved_script_paths_reports_canonical_floor_when_missing() {
        let project = temp_project("scripts-missing");

        let missing = compute_unresolved_script_paths(&project);
        assert_eq!(
            missing,
            vec![
                ".claude/tiki/scripts/mark-audited.mjs".to_string(),
                ".claude/tiki/scripts/reconcile-state.mjs".to_string(),
                ".claude/tiki/scripts/run-hook.mjs".to_string(),
                ".claude/tiki/scripts/state.mjs".to_string(),
            ],
            "missing scripts dir must yield exactly the sorted canonical floor"
        );
        std::fs::remove_dir_all(&project).ok();
    }

    /// #268 Fix B: on a copy install, invocations inside installed command
    /// bodies are checked too — an `extra.mjs` referenced by a command file but
    /// absent on disk is reported (and the present canonical floor is not).
    /// `${CLAUDE_PLUGIN_ROOT}` invocations are ignored.
    #[test]
    fn compute_unresolved_script_paths_scans_installed_command_bodies() {
        let project = temp_project("scripts-cmd-scan");
        write_canonical_scripts(&project);
        let commands = project.join(".claude").join("commands").join("tiki");
        std::fs::create_dir_all(&commands).unwrap();
        std::fs::write(
            commands.join("foo.md"),
            "Run this:\n\
             ```bash\n\
             node .claude/tiki/scripts/state.mjs transition issue:1\n\
             node .claude/tiki/scripts/extra.mjs --flag\n\
             node ${CLAUDE_PLUGIN_ROOT}/scripts/plugin-only.mjs\n\
             ```\n",
        )
        .unwrap();

        let missing = compute_unresolved_script_paths(&project);
        assert_eq!(
            missing,
            vec![".claude/tiki/scripts/extra.mjs".to_string()],
            "only the command-body extra should be unresolved"
        );
        std::fs::remove_dir_all(&project).ok();
    }

    /// #268: `copy_install_detected` is true iff `.claude/commands/tiki/`
    /// exists, and a fixture mirroring the dogfood repo layout (commands dir +
    /// full script floor) is fully healthy.
    #[test]
    fn tiki_doctor_reports_copy_install_and_unresolved_scripts() {
        // Copy-install fixture mirroring this dogfood repo: commands dir +
        // all canonical scripts + a valid .tiki.
        let copy = temp_project("doctor-copy-install");
        write_canonical_scripts(&copy);
        std::fs::create_dir_all(copy.join(".claude").join("commands").join("tiki")).unwrap();
        let tiki = copy.join(".tiki");
        std::fs::create_dir_all(&tiki).unwrap();
        std::fs::write(
            tiki.join("state.json"),
            serde_json::json!({ "schemaVersion": 1, "activeWork": {} }).to_string(),
        )
        .unwrap();

        let report = tiki_doctor(Some(tiki.to_string_lossy().to_string())).unwrap();
        assert!(
            report.copy_install_detected,
            ".claude/commands/tiki/ exists, marker must be true"
        );
        assert!(
            report.unresolved_script_paths.is_empty(),
            "full script floor present, expected empty, got {:?}",
            report.unresolved_script_paths
        );
        std::fs::remove_dir_all(&copy).ok();

        // Plugin-only fixture: no commands dir, no scripts dir.
        let plugin = temp_project("doctor-plugin-only");
        let tiki = plugin.join(".tiki");
        std::fs::create_dir_all(&tiki).unwrap();
        std::fs::write(
            tiki.join("state.json"),
            serde_json::json!({ "schemaVersion": 1, "activeWork": {} }).to_string(),
        )
        .unwrap();

        let report = tiki_doctor(Some(tiki.to_string_lossy().to_string())).unwrap();
        assert!(
            !report.copy_install_detected,
            "no .claude/commands/tiki/, marker must be false"
        );
        assert_eq!(
            report.unresolved_script_paths.len(),
            4,
            "plugin-only install must report the 4-script canonical floor, got {:?}",
            report.unresolved_script_paths
        );
        std::fs::remove_dir_all(&plugin).ok();
    }

    /// #259 lesson: any new IPC field must be proven to survive serde — Tauri
    /// serializes command returns with the same Serialize impl, so a
    /// `skip_serializing` or naming drift silently strips fields from the
    /// payload. Assert the camelCase KEYS exist in the serialized value.
    #[test]
    fn diagnostics_report_serializes_new_camel_case_keys() {
        let project = temp_project("doctor-serde");
        let tiki = project.join(".tiki");
        std::fs::create_dir_all(&tiki).unwrap();
        std::fs::write(
            tiki.join("state.json"),
            serde_json::json!({ "schemaVersion": 1, "activeWork": {} }).to_string(),
        )
        .unwrap();

        let report = tiki_doctor(Some(tiki.to_string_lossy().to_string())).unwrap();
        let value = serde_json::to_value(&report).unwrap();
        let obj = value.as_object().expect("report serializes to an object");
        assert!(
            obj.contains_key("unresolvedScriptPaths"),
            "unresolvedScriptPaths must survive serialization, got keys {:?}",
            obj.keys().collect::<Vec<_>>()
        );
        assert!(
            obj.contains_key("copyInstallDetected"),
            "copyInstallDetected must survive serialization, got keys {:?}",
            obj.keys().collect::<Vec<_>>()
        );
        std::fs::remove_dir_all(&project).ok();
    }

    // ── #283 greenfield init ───────────────────────────────────────────────
    // `init_tiki_project` takes an `AppHandle` (only the binary version is read
    // from it), which is impractical to construct in a `#[cfg(test)]` unit test.
    // So we exercise the AppHandle-free core directly: `install_framework_inner`
    // for the framework files + `fs_utils::seed_state_if_absent` /
    // `write_starter_gitignore` for the state/gitignore the command then calls.

    #[test]
    fn init_tiki_project_blank_folder_happy_path() {
        let project = temp_project("init-happy");

        // a. framework install (the AppHandle-free core).
        install_framework_inner(&project, "9.9.9").unwrap();
        // b. + c. seed state + starter .gitignore (idempotent helpers).
        let seeded = fs_utils::seed_state_if_absent(&project.join(".tiki")).unwrap();
        assert!(seeded, "fresh project must seed a new state.json");
        let wrote_gitignore = fs_utils::write_starter_gitignore(&project).unwrap();
        assert!(wrote_gitignore, "fresh project must write a starter .gitignore");

        // .tiki/state.json exists with the EXACT canonical content.
        let state = std::fs::read_to_string(project.join(".tiki").join("state.json")).unwrap();
        assert_eq!(
            state, "{\n  \"schemaVersion\": 1,\n  \"activeWork\": {}\n}\n",
            "seeded state.json must be the canonical empty-state literal"
        );

        // .tiki/.framework-version exists and carries the version we passed.
        let fw_version =
            std::fs::read_to_string(project.join(".tiki").join(".framework-version")).unwrap();
        assert_eq!(fw_version, "9.9.9");

        // at least one installed command file and one script file.
        let commands_dir = project.join(".claude").join("commands").join("tiki");
        let has_cmd = std::fs::read_dir(&commands_dir)
            .unwrap()
            .flatten()
            .any(|e| e.path().extension().is_some_and(|x| x == "md"));
        assert!(has_cmd, "at least one .claude/commands/tiki/*.md must be installed");

        let scripts_dir = project.join(".claude").join("tiki").join("scripts");
        let has_script = std::fs::read_dir(&scripts_dir)
            .unwrap()
            .flatten()
            .any(|e| e.path().extension().is_some_and(|x| x == "mjs"));
        assert!(has_script, "at least one .claude/tiki/scripts/*.mjs must be installed");

        // reconciler hook is registered in .claude/settings.json.
        let settings = read_settings(&project);
        assert!(
            reconcile_groups(&settings, "Stop") >= 1,
            "reconciler Stop hook must be present in settings.json"
        );

        // .gitignore ignores the runtime files, state.json included (#307),
        // but not the committed record (plans/).
        let gitignore = std::fs::read_to_string(project.join(".gitignore")).unwrap();
        assert!(gitignore.contains("journal.ndjson"));
        assert!(gitignore.lines().any(|l| l.trim() == ".tiki/state.json"));
        assert!(!gitignore.lines().any(|l| l.trim() == ".tiki/plans/"));

        std::fs::remove_dir_all(&project).ok();
    }

    #[test]
    fn init_tiki_project_is_idempotent() {
        let project = temp_project("init-idem");

        // First init.
        install_framework_inner(&project, "1.0.0").unwrap();
        assert!(fs_utils::seed_state_if_absent(&project.join(".tiki")).unwrap());
        assert!(fs_utils::write_starter_gitignore(&project).unwrap());

        // Simulate real work: write an activeWork entry into state.json.
        let with_work = r#"{"schemaVersion":1,"activeWork":{"issue:42":{"type":"issue","issue":{"number":42,"title":"keep me"},"status":"executing","createdAt":"2026-01-01T00:00:00.000Z","lastActivity":"2026-01-01T00:00:00.000Z"}}}"#;
        std::fs::write(project.join(".tiki").join("state.json"), with_work).unwrap();

        // Re-run the init core (idempotent path).
        install_framework_inner(&project, "1.0.0").unwrap();
        let reseeded = fs_utils::seed_state_if_absent(&project.join(".tiki")).unwrap();
        assert!(!reseeded, "second seed must NOT write (state.json present)");
        let wrote_gitignore_again = fs_utils::write_starter_gitignore(&project).unwrap();
        assert!(!wrote_gitignore_again, "second .gitignore write must be a no-op");

        // The activeWork entry must SURVIVE — seed never clobbered it.
        let after = std::fs::read_to_string(project.join(".tiki").join("state.json")).unwrap();
        assert_eq!(after, with_work, "existing activeWork must be preserved byte-for-byte");

        std::fs::remove_dir_all(&project).ok();
    }

    // ── #284 greenfield readiness detector ──────────────────────────────────
    // A truly blank temp dir (no `.claude`, unlike `temp_project`) so we can
    // assert the "degraded is a field, not an Err" contract on an empty folder.
    fn blank_temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("tiki-greenfield-{}-{}", tag, nanos));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn check_greenfield_readiness_blank_folder_all_false() {
        let project = blank_temp_dir("blank");

        // gh_authenticated is environment-dependent; the call must not Err/panic.
        let report = check_greenfield_readiness(project.to_string_lossy().to_string())
            .expect("blank folder must yield Ok, never Err");

        assert!(!report.framework_installed);
        assert!(!report.state_seeded);
        assert!(!report.is_git_repo);
        assert!(!report.has_remote);
        assert!(!report.has_gitignore);

        std::fs::remove_dir_all(&project).ok();
    }

    #[test]
    fn check_greenfield_readiness_detects_tiki() {
        let project = blank_temp_dir("tiki");
        let tiki = project.join(".tiki");
        std::fs::create_dir_all(&tiki).unwrap();
        std::fs::write(tiki.join("state.json"), "{\"schemaVersion\":1,\"activeWork\":{}}").unwrap();
        std::fs::write(tiki.join(".framework-version"), "9.9.9").unwrap();

        let report = check_greenfield_readiness(project.to_string_lossy().to_string())
            .expect("must yield Ok");

        assert!(report.state_seeded, "stateSeeded must be true");
        assert!(report.framework_installed, "frameworkInstalled must be true");

        std::fs::remove_dir_all(&project).ok();
    }

    #[test]
    fn check_greenfield_readiness_detects_git() {
        let project = blank_temp_dir("git");
        std::fs::create_dir_all(project.join(".git")).unwrap();

        let report = check_greenfield_readiness(project.to_string_lossy().to_string())
            .expect("must yield Ok");

        assert!(report.is_git_repo, "isGitRepo must be true");

        std::fs::remove_dir_all(&project).ok();
    }
}

/// #278 — serde wire-shape guard for EVERY struct returned across the Tauri IPC
/// boundary. Generalizes the #259 `tiki_release_archived_survives_serialization`
/// lesson (one field, one struct) into a contract over the whole IPC surface.
///
/// Tauri serializes a `#[tauri::command]` return value with the type's derived
/// `Serialize` impl, so the JSON the React frontend receives IS exactly
/// `serde_json::to_value(&value)`. These tests pin that JSON:
///   - expected camelCase keys are PRESENT (a dropped/mis-renamed field fails here);
///   - `skip_serializing_if = "Option::is_none"` fields are present-when-Some and
///     ABSENT-when-None (asserted both directions);
///   - non-optional and `#[serde(default)]` fields are ALWAYS present, even at their
///     default/false value (the #259 invariant — `archived:false`,
///     `unresolvedScriptPaths:[]`);
///   - the `#[serde(tag = "type")]` `WorkContext` union emits `type:"issue"` /
///     `type:"release"`.
///
/// If a field is renamed, dropped, or re-tagged on the wire, one of these fails
/// even when every behavioral test stays green — do not relax the assertions.
#[cfg(test)]
mod ipc_serialization {
    use crate::github::{
        GitHubComment, GitHubCommentAuthor, GitHubIssue, GitHubLabel, GitHubPrAuthor,
        GitHubPrDetail, GitHubPrFile, GitHubPrReview, GitHubPrStatusCheck, GitHubPullRequest,
        GitHubRelease,
    };
    use crate::state::{
        DiagnosticsReport, IssueContext, IssueRef, Phase, PhaseProgress, PhaseProgressStatus,
        PhaseStatus, PipelineStep, ReleaseCheck, ReleaseContext, ReleaseRef, StaleActivePlan,
        TikiPlan, TikiRelease, TikiReleaseIssue, TikiReleaseStatus, TikiState,
        UnverifiedCriterion, WorkContext, WorkStatus,
    };
    use serde_json::Value;
    use std::collections::HashMap;

    /// Assert every name in `keys` is a present key on the serialized object.
    fn assert_keys_present(value: &Value, keys: &[&str]) {
        let obj = value
            .as_object()
            .unwrap_or_else(|| panic!("expected a JSON object, got {value}"));
        for k in keys {
            assert!(
                obj.contains_key(*k),
                "expected camelCase key `{k}` present; got keys {:?}",
                obj.keys().collect::<Vec<_>>()
            );
        }
    }

    fn assert_key_absent(value: &Value, key: &str) {
        let obj = value.as_object().expect("expected a JSON object");
        assert!(
            !obj.contains_key(key),
            "key `{key}` must be ABSENT when None (skip_serializing_if), got {:?}",
            obj.keys().collect::<Vec<_>>()
        );
    }

    // ── TikiRelease — folds in the #259 `archived` invariant ───────────────────
    #[test]
    fn tiki_release_wire_shape() {
        // Fully populated (name/updatedAt Some).
        let full = TikiRelease {
            version: "v1.2.3".to_string(),
            name: Some("Tiki v1.2.3".to_string()),
            status: TikiReleaseStatus::Shipped,
            issues: vec![TikiReleaseIssue {
                number: 7,
                title: "thing".to_string(),
            }],
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: Some("2026-01-02T00:00:00Z".to_string()),
            archived: true,
        };
        let v = serde_json::to_value(&full).unwrap();
        assert_keys_present(
            &v,
            &["version", "name", "status", "issues", "createdAt", "updatedAt", "archived"],
        );
        // Nested TikiReleaseIssue camelCase keys.
        assert_keys_present(&v["issues"][0], &["number", "title"]);

        // #259 invariant (folded): `archived` is non-Option + #[serde(default)],
        // so it MUST be present even when false — this is the exact check the old
        // `tiki_release_archived_survives_serialization` test asserted, kept here.
        let archived_false = TikiRelease {
            version: "v1.0.0".to_string(),
            name: None,
            status: TikiReleaseStatus::Active,
            issues: vec![],
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: None,
            archived: false,
        };
        let v0 = serde_json::to_value(&archived_false).unwrap();
        assert_eq!(
            v0.get("archived").and_then(Value::as_bool),
            Some(false),
            "`archived` must be present in the serialized TikiRelease even when false \
             so it crosses the Tauri IPC boundary — the stale `status` must not become \
             the only completed-signal the UI receives (#255/#258/#259)"
        );
        // Mirror #259 directly: present == true when archived.
        assert_eq!(v.get("archived").and_then(Value::as_bool), Some(true));
        // skip_serializing_if Option::is_none — name/updatedAt absent when None.
        assert_key_absent(&v0, "name");
        assert_key_absent(&v0, "updatedAt");
        // snake_case enum value for status.
        assert_eq!(v0["status"], "active");
        assert_eq!(v["status"], "shipped");
    }

    // ── TikiState ──────────────────────────────────────────────────────────────
    #[test]
    fn tiki_state_wire_shape() {
        let mut active = HashMap::new();
        active.insert(
            "issue:42".to_string(),
            WorkContext::Issue(sample_issue_context(true)),
        );
        let state = TikiState {
            schema_version: 2,
            active_work: active,
            history: None,
            extra: Default::default(),
        };
        let v = serde_json::to_value(&state).unwrap();
        // schemaVersion + activeWork always present; history absent when None.
        assert_keys_present(&v, &["schemaVersion", "activeWork"]);
        assert_key_absent(&v, "history");
        assert_eq!(v["schemaVersion"], 2);
        assert!(v["activeWork"]["issue:42"].is_object());
    }

    // ── WorkContext union (#[serde(tag = "type")]) + IssueContext ──────────────
    fn sample_issue_context(with_optionals: bool) -> IssueContext {
        IssueContext {
            issue: IssueRef {
                number: 42,
                title: Some("an issue".to_string()),
                body: None,
                state: None,
                labels: None,
                label_details: None,
                url: None,
                created_at: None,
                updated_at: None,
                extra: Default::default(),
            },
            status: WorkStatus::Executing,
            pipeline_step: if with_optionals {
                Some(PipelineStep::Execute)
            } else {
                None
            },
            pipeline_history: None,
            phase: if with_optionals {
                Some(PhaseProgress {
                    total: 3,
                    current: 2,
                    status: PhaseProgressStatus::Executing,
                    heal_attempts: None,
                    extra: Default::default(),
                })
            } else {
                None
            },
            parallel_execution: None,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            last_activity: None,
            audit_passed: if with_optionals { Some(true) } else { None },
            yolo: None,
            commit: None,
            parent_release: None,
            error: None,
            extra: Default::default(),
        }
    }

    #[test]
    fn work_context_issue_tag_and_issue_context_wire_shape() {
        let ctx = WorkContext::Issue(sample_issue_context(true));
        let v = serde_json::to_value(&ctx).unwrap();
        // #[serde(tag = "type")] discriminant.
        assert_eq!(v["type"], "issue");
        // IssueContext fields are flattened alongside `type`.
        assert_keys_present(
            &v,
            &["type", "issue", "status", "pipelineStep", "phase", "createdAt", "auditPassed"],
        );
        // Enum rename values.
        assert_eq!(v["status"], "executing"); // WorkStatus lowercase
        assert_eq!(v["pipelineStep"], "EXECUTE"); // PipelineStep SCREAMING_SNAKE_CASE
        // Nested IssueRef camelCase: present `number`/`title`, absent optionals.
        assert_keys_present(&v["issue"], &["number", "title"]);
        assert_key_absent(&v["issue"], "body");
        assert_key_absent(&v["issue"], "createdAt");
        // Nested PhaseProgress.
        assert_keys_present(&v["phase"], &["total", "current", "status"]);
    }

    #[test]
    fn issue_context_optionals_absent_when_none() {
        // Same struct, optionals = None: skip_serializing_if drops them entirely.
        let ctx = WorkContext::Issue(sample_issue_context(false));
        let v = serde_json::to_value(&ctx).unwrap();
        assert_eq!(v["type"], "issue");
        // Required survive.
        assert_keys_present(&v, &["type", "issue", "status", "createdAt"]);
        // skip_serializing_if = Option::is_none — both directions asserted vs the
        // Some-variant test above. pipelineStep/phase/auditPassed must vanish.
        assert_key_absent(&v, "pipelineStep");
        assert_key_absent(&v, "phase");
        assert_key_absent(&v, "auditPassed");
        assert_key_absent(&v, "lastActivity");
        assert_key_absent(&v, "parentRelease");
    }

    #[test]
    fn work_context_release_tag_wire_shape() {
        let ctx = WorkContext::Release(ReleaseContext {
            release: ReleaseRef {
                version: "v1.2.0".to_string(),
                issues: vec![1, 2],
                current_issue: Some(1),
                completed_issues: vec![],
                milestone: None,
                current_issues: None,
                completed_branches: None,
                extra: Default::default(),
            },
            status: WorkStatus::Shipping,
            pipeline_step: Some(PipelineStep::Ship),
            phase: None,
            parallel_execution: None,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            last_activity: None,
            error: None,
            extra: Default::default(),
        });
        let v = serde_json::to_value(&ctx).unwrap();
        assert_eq!(v["type"], "release");
        assert_keys_present(&v, &["type", "release", "status", "pipelineStep", "createdAt"]);
        assert_keys_present(
            &v["release"],
            &["version", "issues", "currentIssue", "completedIssues"],
        );
        assert_key_absent(&v["release"], "milestone");
    }

    // ── TikiPlan + Phase ───────────────────────────────────────────────────────
    /// get_plan -> PlanEditor -> save_plan must not strip what plan.mjs wrote:
    /// fields the structs do not model survive a typed read + write.
    #[test]
    fn plan_round_trip_keeps_unmodelled_fields() {
        let raw = serde_json::json!({
            "schemaVersion": 1,
            "issue": { "number": 9, "title": "t" },
            "createdAt": "2026-01-01T00:00:00Z",
            "notes": "retrospective plan",
            "research": ["auth-flow"],
            "unlocks": [{ "file": "tests/a.test.ts", "reason": "wrong fixture", "at": "2026-01-02T00:00:00Z" }],
            "requirements": [{ "id": "R1", "text": "Users can log in", "criteria": ["SC1"] }],
            "successCriteria": [{
                "id": "SC1", "description": "login works", "kind": "auto",
                "check": { "command": "node --test", "expect": "/# fail 0/" },
                "abandoned": { "reason": "no runner", "by": "eric", "at": "2026-01-03T00:00:00Z" },
                "futureField": 42
            }],
            "phases": [{ "number": 1, "title": "p", "status": "pending", "content": "c", "futurePhaseField": true }]
        });
        let plan: TikiPlan = serde_json::from_value(raw.clone()).unwrap();
        let v = serde_json::to_value(&plan).unwrap();
        for key in ["notes", "research", "unlocks", "requirements"] {
            assert_eq!(v[key], raw[key], "plan.{key} must survive a round trip");
        }
        assert_eq!(v["successCriteria"][0]["abandoned"], raw["successCriteria"][0]["abandoned"]);
        assert_eq!(v["successCriteria"][0]["futureField"], 42);
        assert_eq!(v["phases"][0]["futurePhaseField"], true);
    }

    #[test]
    fn tiki_plan_and_phase_wire_shape() {
        let plan = TikiPlan {
            issue: None,
            issue_number: None,
            title: None,
            description: None,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            schema_version: Some(1),
            success_criteria: None,
            phases: vec![Phase {
                number: 1,
                title: "phase one".to_string(),
                status: PhaseStatus::Completed,
                content: Some("body".to_string()),
                verification: Some(vec!["check".to_string()]),
                addresses_criteria: Some(vec!["SC1".to_string()]),
                files: Some(vec!["a.rs".to_string()]),
                tasks: None,
                dependencies: Some(vec![]),
                started_at: None,
                completed_at: Some("2026-01-02T00:00:00Z".to_string()),
                summary: None,
                extra: Default::default(),
            }],
            coverage_matrix: None,
            audited: Some(true),
            audited_at: None,
            locked_files: None,
            tdd_warnings: None,
            extra: Default::default(),
        };
        let v = serde_json::to_value(&plan).unwrap();
        // createdAt always present; phases array present; optional-None keys absent.
        assert_keys_present(&v, &["createdAt", "schemaVersion", "phases", "audited"]);
        assert_key_absent(&v, "issue");
        assert_key_absent(&v, "coverageMatrix");
        assert_key_absent(&v, "auditedAt");

        let phase = &v["phases"][0];
        assert_keys_present(
            phase,
            &[
                "number",
                "title",
                "status",
                "content",
                "verification",
                "addressesCriteria",
                "files",
                "dependencies",
                "completedAt",
            ],
        );
        assert_eq!(phase["status"], "completed"); // PhaseStatus lowercase
        // skip_serializing_if None on Phase.
        assert_key_absent(phase, "tasks");
        assert_key_absent(phase, "startedAt");
        assert_key_absent(phase, "summary");
    }

    /// #314: executable-criteria fields (kind, check, evidence, redEvidence,
    /// verified) and the plan's lockedFiles survive the get_plan IPC round
    /// trip. Before #314 the struct dropped them, so the checklist could not
    /// show evidence.
    #[test]
    fn success_criterion_evidence_round_trips_over_ipc() {
        let raw = serde_json::json!({
            "schemaVersion": 1,
            "issue": { "number": 9, "title": "t" },
            "createdAt": "2026-01-01T00:00:00Z",
            "phases": [{ "number": 1, "title": "p", "status": "completed", "content": "c" }],
            "lockedFiles": ["tests/a.test.ts"],
            "tddWarnings": ["SC2: check already passes"],
            "successCriteria": [
                {
                    "id": "SC1", "description": "auto", "kind": "auto",
                    "check": { "command": "pnpm test", "expect": "/1 passed/" },
                    "verified": true, "verifiedAt": "2026-01-02T00:00:00Z",
                    "redEvidence": { "method": "check", "passed": false, "ts": "2026-01-01T00:00:00Z", "exitCode": 1 },
                    "evidence": {
                        "method": "check", "passed": true, "ts": "2026-01-02T00:00:00Z",
                        "command": "pnpm test", "exitCode": 0, "matched": true, "tail": "1 passed",
                        "outputHash": "sha256:00", "commit": "abc", "durationMs": 12
                    }
                },
                { "id": "SC2", "description": "legacy" }
            ]
        });
        let plan: TikiPlan = serde_json::from_value(raw).unwrap();
        let v = serde_json::to_value(&plan).unwrap();
        let sc1 = &v["successCriteria"][0];
        assert_eq!(sc1["kind"], "auto");
        assert_eq!(sc1["check"]["expect"], "/1 passed/");
        assert_eq!(sc1["verified"], true);
        assert_eq!(sc1["evidence"]["passed"], true);
        assert_eq!(sc1["evidence"]["tail"], "1 passed");
        assert_eq!(sc1["evidence"]["exitCode"], 0);
        assert_eq!(sc1["redEvidence"]["passed"], false);
        assert_eq!(v["lockedFiles"][0], "tests/a.test.ts");
        assert_eq!(v["tddWarnings"][0], "SC2: check already passes");
        // A legacy criterion keeps its old wire shape: no new keys appear.
        let sc2 = &v["successCriteria"][1];
        assert_key_absent(sc2, "kind");
        assert_key_absent(sc2, "evidence");
        assert_key_absent(sc2, "verified");
    }

    // ── DiagnosticsReport + ReleaseCheck ───────────────────────────────────────
    #[test]
    fn diagnostics_report_and_release_check_wire_shape() {
        let report = DiagnosticsReport {
            framework_version: Some("9.9.9".to_string()),
            state_valid: true,
            schema_version: Some(1),
            active_work_count: 0,
            release_checks: vec![ReleaseCheck {
                version: "v1.0.0".to_string(),
                location: "archive".to_string(),
                status: "active".to_string(),
                archived_but_active: true,
            }],
            recent_releases_missing_json: vec![],
            reconciler_hook_installed: false,
            // #[serde(default)] empty vec — must still serialize as `[]`, not vanish.
            unresolved_script_paths: vec![],
            copy_install_detected: false,
            unverified_shipped_criteria: vec![UnverifiedCriterion {
                issue: 10,
                id: "SC1".to_string(),
                description: "the badge renders correctly".to_string(),
            }],
            stale_active_plans: vec![StaleActivePlan {
                issue: 50,
                plan_path: "plans/issue-50.json".to_string(),
                newest_timestamp: Some("2026-05-03T00:00:00.000Z".to_string()),
            }],
            legacy_artifacts: Default::default(),
            workflow_findings: Default::default(),
            tracked_runtime_state: vec![],
        };
        let v = serde_json::to_value(&report).unwrap();
        assert_keys_present(
            &v,
            &[
                "frameworkVersion",
                "stateValid",
                "schemaVersion",
                "activeWorkCount",
                "releaseChecks",
                "recentReleasesMissingJson",
                "reconcilerHookInstalled",
                "unresolvedScriptPaths",
                "copyInstallDetected",
                "unverifiedShippedCriteria",
                "staleActivePlans",
                "legacyArtifacts",
                "workflowFindings",
                "trackedRuntimeState",
            ],
        );
        assert_eq!(
            v["legacyArtifacts"],
            serde_json::json!({ "legacyCommandFiles": [], "orphanedStateView": false })
        );
        assert_eq!(
            v["workflowFindings"],
            serde_json::json!({ "total": 0, "byKind": {}, "recent": [] })
        );
        assert_eq!(v["trackedRuntimeState"], serde_json::json!([]), "#307: [] even when empty");
        // #[serde(default)] / non-optional: present even at default value.
        assert_eq!(
            v["unresolvedScriptPaths"],
            serde_json::json!([]),
            "unresolvedScriptPaths must serialize as [] even when empty (#268)"
        );
        assert_eq!(v["copyInstallDetected"], false);
        assert_eq!(v["reconcilerHookInstalled"], false);

        let check = &v["releaseChecks"][0];
        assert_keys_present(
            check,
            &["version", "location", "status", "archivedButActive"],
        );
        assert_eq!(check["archivedButActive"], true);

        // #281: entries carry the camelCase {issue, id, description} shape the
        // frontend mirrors.
        let crit = &v["unverifiedShippedCriteria"][0];
        assert_keys_present(crit, &["issue", "id", "description"]);
        assert_eq!(crit["issue"], 10);
        assert_eq!(crit["id"], "SC1");
    }

    // ── GitHubRelease — Some + None both directions ────────────────────────────
    #[test]
    fn github_release_optionals_both_directions() {
        // Some: name/publishedAt/url present.
        let full = GitHubRelease {
            tag_name: "v0.7.3".to_string(),
            name: Some("Tiki v0.7.3".to_string()),
            is_draft: false,
            is_prerelease: false,
            published_at: Some("2026-05-22T09:00:00Z".to_string()),
            url: Some("https://github.com/o/r/releases/tag/v0.7.3".to_string()),
        };
        let v = serde_json::to_value(&full).unwrap();
        assert_keys_present(
            &v,
            &["tagName", "name", "isDraft", "isPrerelease", "publishedAt", "url"],
        );
        assert_eq!(v["isDraft"], false);

        // None: name/publishedAt/url ABSENT (skip_serializing_if), required survive.
        let draft = GitHubRelease {
            tag_name: "v0.8.0-draft".to_string(),
            name: None,
            is_draft: true,
            is_prerelease: true,
            published_at: None,
            url: None,
        };
        let v2 = serde_json::to_value(&draft).unwrap();
        assert_keys_present(&v2, &["tagName", "isDraft", "isPrerelease"]);
        assert_key_absent(&v2, "name");
        assert_key_absent(&v2, "publishedAt");
        assert_key_absent(&v2, "url");
    }

    // ── GitHubIssue ────────────────────────────────────────────────────────────
    #[test]
    fn github_issue_wire_shape() {
        let issue = GitHubIssue {
            number: 233,
            title: "Split github.rs".to_string(),
            body: Some("Refactor.".to_string()),
            state: "OPEN".to_string(),
            labels: vec![GitHubLabel {
                id: "L_1".to_string(),
                name: "refactor".to_string(),
                color: "ededed".to_string(),
                description: Some("code cleanup".to_string()),
            }],
            url: "https://github.com/o/r/issues/233".to_string(),
            created_at: "2026-05-22T10:00:00Z".to_string(),
            updated_at: "2026-05-22T11:30:00Z".to_string(),
        };
        let v = serde_json::to_value(&issue).unwrap();
        assert_keys_present(
            &v,
            &["number", "title", "body", "state", "labels", "url", "createdAt", "updatedAt"],
        );
        // Nested GitHubLabel.
        assert_keys_present(&v["labels"][0], &["id", "name", "color", "description"]);

        // body None -> absent.
        let no_body = GitHubIssue {
            body: None,
            ..issue
        };
        let v2 = serde_json::to_value(&no_body).unwrap();
        assert_key_absent(&v2, "body");
    }

    // ── GitHubPullRequest ──────────────────────────────────────────────────────
    #[test]
    fn github_pull_request_wire_shape() {
        let pr = GitHubPullRequest {
            number: 42,
            title: "Add feature".to_string(),
            state: "OPEN".to_string(),
            head_ref_name: "feature/add".to_string(),
            base_ref_name: "main".to_string(),
            url: "https://github.com/o/r/pull/42".to_string(),
            is_draft: false,
            review_decision: Some("APPROVED".to_string()),
            author: Some(GitHubPrAuthor {
                login: "octocat".to_string(),
            }),
            labels: vec![GitHubLabel {
                id: "L_1".to_string(),
                name: "enhancement".to_string(),
                color: "a2eeef".to_string(),
                description: None,
            }],
            body: Some("Implements.".to_string()),
            status_check_rollup: vec![GitHubPrStatusCheck {
                context: None,
                name: Some("build".to_string()),
                state: None,
                status: Some("COMPLETED".to_string()),
                conclusion: Some("SUCCESS".to_string()),
                details_url: Some("https://github.com/o/r/actions/runs/1".to_string()),
            }],
        };
        let v = serde_json::to_value(&pr).unwrap();
        assert_keys_present(
            &v,
            &[
                "number",
                "title",
                "state",
                "headRefName",
                "baseRefName",
                "url",
                "isDraft",
                "reviewDecision",
                "author",
                "labels",
                "body",
                "statusCheckRollup",
            ],
        );
        assert_keys_present(&v["author"], &["login"]);
        // Nested status check camelCase (detailsUrl).
        assert_keys_present(&v["statusCheckRollup"][0], &["name", "status", "conclusion", "detailsUrl"]);
    }

    // ── GitHubPrDetail (+ nested GitHubPrFile / GitHubPrReview) ────────────────
    #[test]
    fn github_pr_detail_wire_shape() {
        let detail = GitHubPrDetail {
            number: 99,
            title: "Big change".to_string(),
            body: Some("Detailed.".to_string()),
            state: "MERGED".to_string(),
            head_ref_name: "big/change".to_string(),
            base_ref_name: "main".to_string(),
            url: "https://github.com/o/r/pull/99".to_string(),
            is_draft: false,
            review_decision: Some("APPROVED".to_string()),
            author: Some(GitHubPrAuthor {
                login: "dev".to_string(),
            }),
            labels: vec![],
            status_check_rollup: vec![],
            additions: 120,
            deletions: 30,
            commits: serde_json::json!([{ "oid": "abc123" }]),
            files: vec![GitHubPrFile {
                path: "src/lib.rs".to_string(),
                additions: 10,
                deletions: 2,
            }],
            reviews: vec![GitHubPrReview {
                author: Some(GitHubPrAuthor {
                    login: "reviewer".to_string(),
                }),
                state: "APPROVED".to_string(),
                body: Some("LGTM".to_string()),
            }],
        };
        let v = serde_json::to_value(&detail).unwrap();
        assert_keys_present(
            &v,
            &[
                "number",
                "title",
                "body",
                "state",
                "headRefName",
                "baseRefName",
                "url",
                "isDraft",
                "reviewDecision",
                "author",
                "labels",
                "statusCheckRollup",
                "additions",
                "deletions",
                "commits",
                "files",
                "reviews",
            ],
        );
        assert_keys_present(&v["files"][0], &["path", "additions", "deletions"]);
        assert_keys_present(&v["reviews"][0], &["author", "state", "body"]);
    }

    // ── GitHubComment ──────────────────────────────────────────────────────────
    #[test]
    fn github_comment_wire_shape() {
        let comment = GitHubComment {
            id: "IC_1".to_string(),
            author: GitHubCommentAuthor {
                login: "octocat".to_string(),
            },
            body: "Looks good.".to_string(),
            created_at: "2026-05-22T12:00:00Z".to_string(),
            url: "https://github.com/o/r/issues/233#issuecomment-1".to_string(),
        };
        let v = serde_json::to_value(&comment).unwrap();
        assert_keys_present(&v, &["id", "author", "body", "createdAt", "url"]);
        assert_keys_present(&v["author"], &["login"]);
    }
}

/// Saving and renaming release definitions from the desktop.
#[cfg(test)]
mod release_save_tests {
    use super::*;
    use serde_json::json;

    fn temp_tiki(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("tiki-release-save-{}-{}", tag, nanos));
        std::fs::create_dir_all(dir.join("releases/archive")).unwrap();
        dir
    }

    fn save(tiki: &Path, version: &str, old: Option<&str>) -> Result<(), String> {
        let release = serde_json::from_value(json!({
            "version": version, "status": "active", "issues": [], "createdAt": "2026-01-01T00:00:00Z"
        }))
        .unwrap();
        save_tiki_release(release, old.map(String::from), Some(tiki.to_string_lossy().into()))
    }

    /// Every definition as "v1" or "archive/v1", sorted.
    fn files(tiki: &Path) -> Vec<String> {
        let mut found = Vec::new();
        for (dir, prefix) in [("releases", ""), ("releases/archive", "archive/")] {
            for entry in std::fs::read_dir(tiki.join(dir)).unwrap().flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if let Some(v) = name.strip_suffix(".json") {
                    found.push(format!("{}{}", prefix, v));
                }
            }
        }
        found.sort();
        found
    }

    #[test]
    fn creates_edits_and_renames() {
        let tiki = temp_tiki("ok");
        save(&tiki, "v1.0.0", None).unwrap();
        save(&tiki, "v1.0.0", Some("v1.0.0")).unwrap();
        save(&tiki, "v1.1.0", Some("v1.0.0")).unwrap();
        assert_eq!(files(&tiki), ["v1.1.0"]);
        assert!(!tiki.join("state.json.lock").exists(), "lock released");
        std::fs::remove_dir_all(&tiki).ok();
    }

    #[test]
    fn an_edit_keeps_fields_the_desktop_does_not_know() {
        let tiki = temp_tiki("fields");
        let file = tiki.join("releases/archive/v0.9.0.json");
        let done = "2026-01-02T00:00:00Z";
        std::fs::write(&file, json!({ "version": "v0.9.0", "shipped": true, "completedAt": done, "issues": [{ "number": 1, "title": "x" }] }).to_string()).unwrap();
        save(&tiki, "v0.9.0", Some("v0.9.0")).unwrap();
        let saved: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(saved["completedAt"], done);
        assert_eq!(saved["shipped"], true);
        assert_eq!(saved["issues"], json!([]), "the edit itself is written");
        std::fs::remove_dir_all(&tiki).ok();
    }

    #[test]
    fn an_unreadable_folder_stops_the_save_but_a_missing_one_does_not() {
        let tiki = temp_tiki("unreadable");
        let archive = tiki.join("releases/archive");
        std::fs::remove_dir(&archive).unwrap();
        save(&tiki, "v1.0.0", None).unwrap();
        // A file in the folder's place cannot be listed.
        std::fs::write(&archive, "").unwrap();
        assert!(save(&tiki, "v1.1.0", None).unwrap_err().contains("could not read"));
        assert!(!tiki.join("releases/v1.1.0.json").exists());
        std::fs::remove_dir_all(&tiki).ok();
    }

    #[test]
    fn a_delete_waits_for_a_running_save() {
        let tiki = temp_tiki("delete-lock");
        save(&tiki, "v1.0.0", None).unwrap();
        let (locked, is_locked) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                fs_utils::with_state_lock(&tiki, || {
                    locked.send(()).unwrap();
                    std::thread::sleep(std::time::Duration::from_millis(300));
                    assert_eq!(files(&tiki), ["v1.0.0"], "deleted while locked");
                    Ok(())
                })
                .unwrap();
            });
            is_locked.recv().unwrap();
            delete_tiki_release("v1.0.0".into(), Some(tiki.to_string_lossy().into())).unwrap();
        });
        assert!(files(&tiki).is_empty());
        std::fs::remove_dir_all(&tiki).ok();
    }

    #[test]
    fn a_stale_edit_does_not_bring_a_release_back() {
        let tiki = temp_tiki("stale");
        save(&tiki, "v1.1.0", None).unwrap();
        for version in ["v1.0.0", "v1.2.0"] {
            assert!(save(&tiki, version, Some("v1.0.0")).unwrap_err().contains("no longer exists"));
        }
        assert_eq!(files(&tiki), ["v1.1.0"]);
        std::fs::remove_dir_all(&tiki).ok();
    }

    #[test]
    fn an_archived_release_stays_archived_under_its_version() {
        let tiki = temp_tiki("archived");
        std::fs::write(tiki.join("releases/archive/v0.9.0.json"), "{}").unwrap();
        save(&tiki, "v0.9.0", Some("v0.9.0")).unwrap();
        let err = save(&tiki, "v0.9.1", Some("v0.9.0")).unwrap_err();
        assert!(err.contains("has shipped"), "{err}");
        assert_eq!(files(&tiki), ["archive/v0.9.0"]);
        std::fs::remove_dir_all(&tiki).ok();
    }

    #[test]
    fn never_overwrites_another_release_or_differs_only_in_case() {
        let tiki = temp_tiki("taken");
        save(&tiki, "v1.0.0-beta", None).unwrap();
        save(&tiki, "v2.0.0", None).unwrap();
        std::fs::write(tiki.join("releases/archive/v0.9.0.json"), "{}").unwrap();
        for (version, old) in [
            ("v2.0.0", None),
            ("v0.9.0", None),
            ("0.9.0", None),
            ("2.0.0", None),
            ("v2.0.0", Some("v1.0.0-beta")),
            ("v0.9.0", Some("v1.0.0-beta")),
            ("v1.0.0-Beta", Some("v1.0.0-beta")),
        ] {
            let err = save(&tiki, version, old).unwrap_err();
            assert!(err.contains("already exists"), "{version}: {err}");
        }
        assert_eq!(files(&tiki), ["archive/v0.9.0", "v1.0.0-beta", "v2.0.0"]);
        std::fs::remove_dir_all(&tiki).ok();
    }

    #[test]
    fn a_tracked_release_keeps_its_version() {
        for (tag, work) in [
            ("release", json!({ "release:v1.0.0": { "type": "release" } })),
            ("child", json!({ "issue:1": { "type": "issue", "parentRelease": "v1.0.0" } })),
            ("release-no-v", json!({ "release:1.0.0": { "type": "release" } })),
            ("child-no-v", json!({ "issue:1": { "type": "issue", "parentRelease": "1.0.0" } })),
        ] {
            let tiki = temp_tiki(tag);
            save(&tiki, "v1.0.0", None).unwrap();
            std::fs::write(tiki.join("state.json"), json!({ "activeWork": work }).to_string()).unwrap();
            assert!(save(&tiki, "v1.1.0", Some("v1.0.0")).unwrap_err().contains("being worked on"));
            save(&tiki, "v1.0.0", Some("v1.0.0")).expect("other edits are fine");
            assert_eq!(files(&tiki), ["v1.0.0"]);
            std::fs::remove_dir_all(&tiki).ok();
        }
    }
}

/// #311: the desktop write path (Pause / Reset / Remove) is locked, checks the
/// transition table, keeps every field, and tombstones removals.
#[cfg(test)]
mod work_action_tests {
    use super::*;
    use serde_json::{json, Value};

    const ALL_FIELDS: &str = include_str!("../../../../packages/shared/fixtures/state-all-fields.json");
    const NOW: &str = "2026-12-15T12:00:00.000Z";

    fn temp_tiki(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("tiki-work-action-{}-{}", tag, nanos));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_state(tiki: &Path, v: &Value) {
        std::fs::write(tiki.join("state.json"), serde_json::to_string_pretty(v).unwrap()).unwrap();
    }

    fn read_state(tiki: &Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(tiki.join("state.json")).unwrap()).unwrap()
    }

    /// The all-fields fixture plus a field nobody models at every level.
    fn fixture_with_unknown_fields() -> Value {
        let mut v: Value = serde_json::from_str(ALL_FIELDS).unwrap();
        v["futureRootField"] = json!({ "kept": true });
        let issue = &mut v["activeWork"]["issue:42"];
        issue["futureEntryField"] = json!("kept");
        issue["issue"]["futureIssueField"] = json!(1);
        issue["phase"]["futurePhaseField"] = json!([1, 2]);
        issue["phase"]["healAttempts"][0]["futureHealField"] = json!(null);
        issue["parallelExecution"]["futureParallelField"] = json!("x");
        issue["error"]["futureErrorField"] = json!("x");
        let rel = &mut v["activeWork"]["release:v1.2.0"];
        rel["futureReleaseEntryField"] = json!("kept");
        rel["release"]["futureReleaseField"] = json!({ "a": 1 });
        rel["error"]["futureErrorField"] = json!(2);
        let h = &mut v["history"];
        h["futureHistoryField"] = json!("kept");
        h["recentIssues"][0]["futureRecordField"] = json!("kept");
        h["recentReleases"][0]["futureRecordField"] = json!("kept");
        h["lastCompletedRelease"]["futureRecordField"] = json!("kept");
        h["removed"][0]["futureTombstoneField"] = json!("kept");
        v
    }

    /// SC1: every schema field (and every unknown field) survives a desktop write.
    #[test]
    fn every_field_survives_a_desktop_pause() {
        let tiki = temp_tiki("roundtrip");
        let before = fixture_with_unknown_fields();
        write_state(&tiki, &before);

        update_work_status_at(&tiki, "issue:42", WorkAction::Pause).expect("pause executing");

        let after = read_state(&tiki);
        let mut expected = before.clone();
        expected["activeWork"]["issue:42"]["status"] = json!("paused");
        expected["activeWork"]["issue:42"]["lastActivity"] =
            after["activeWork"]["issue:42"]["lastActivity"].clone();
        assert_ne!(
            after["activeWork"]["issue:42"]["lastActivity"],
            before["activeWork"]["issue:42"]["lastActivity"],
            "lastActivity is bumped"
        );
        assert_eq!(after, expected, "a desktop write must change only status + lastActivity");
        assert!(!tiki.join("state.json.lock").exists(), "lock released");
    }

    /// The plain fixture survives deserialize → serialize unchanged.
    #[test]
    fn all_fields_fixture_round_trips_through_the_structs() {
        let v: Value = serde_json::from_str(ALL_FIELDS).unwrap();
        let state: TikiState = serde_json::from_value(v.clone()).unwrap();
        assert_eq!(serde_json::to_value(&state).unwrap(), v);
    }

    fn state_with_issue(status: &str) -> Value {
        json!({
            "schemaVersion": 1,
            "activeWork": {
                "issue:7": {
                    "type": "issue",
                    "issue": { "number": 7, "title": "seven" },
                    "status": status,
                    "phase": { "current": 1, "total": 2, "status": "executing" },
                    "createdAt": "2026-12-01T00:00:00.000Z",
                    "lastActivity": "2026-12-01T00:00:00.000Z"
                }
            }
        })
    }

    /// SC3 (Rust side): Pause from completed is refused and nothing is written.
    #[test]
    fn pause_from_completed_is_refused() {
        let tiki = temp_tiki("pause-completed");
        let before = state_with_issue("completed");
        write_state(&tiki, &before);
        let raw_before = std::fs::read_to_string(tiki.join("state.json")).unwrap();

        let err = update_work_status_at(&tiki, "issue:7", WorkAction::Pause).unwrap_err();
        assert!(err.contains("illegal transition"), "{}", err);
        assert_eq!(
            std::fs::read_to_string(tiki.join("state.json")).unwrap(),
            raw_before,
            "a refused action must not touch the file"
        );
        assert!(!tiki.join("state.json.lock").exists(), "lock released on error");
    }

    #[test]
    fn pause_and_reset_follow_the_transition_table() {
        let cases = [
            ("pending", WorkAction::Pause, true),
            ("reviewing", WorkAction::Pause, true),
            ("planning", WorkAction::Pause, true),
            ("executing", WorkAction::Pause, true),
            ("shipping", WorkAction::Pause, true), // #305: ship can pause
            ("completed", WorkAction::Pause, false),
            ("failed", WorkAction::Pause, false),
            ("paused", WorkAction::Reset, true),
            ("failed", WorkAction::Reset, true),
            ("executing", WorkAction::Reset, true),
            ("shipping", WorkAction::Reset, false),
            ("completed", WorkAction::Reset, false),
        ];
        for (status, action, legal) in cases {
            let mut state: TikiState = serde_json::from_value(state_with_issue(status)).unwrap();
            let label = format!("{:?} from {}", action, status);
            let res = apply_work_action(&mut state, "issue:7", &action, NOW);
            assert_eq!(res.is_ok(), legal, "{}: {:?}", label, res);
        }
    }

    /// User decision (#305): a stale executing item resets directly, and the
    /// result is a valid step/status pair the shim will accept afterwards.
    #[test]
    fn reset_from_executing_lands_on_get_pending() {
        let mut v = state_with_issue("executing");
        v["activeWork"]["issue:7"]["pipelineStep"] = json!("EXECUTE");
        let mut state: TikiState = serde_json::from_value(v).unwrap();
        apply_work_action(&mut state, "issue:7", &WorkAction::Reset, NOW).unwrap();
        let WorkContext::Issue(ctx) = &state.active_work["issue:7"] else { panic!("issue") };
        assert_eq!(ctx.status, WorkStatus::Pending);
        let step = ctx.pipeline_step.clone().expect("step set");
        assert!(crate::state_transition::step_allows_status(&step, &ctx.status));
    }

    #[test]
    fn reset_clears_phase_parallel_group_and_error() {
        let mut v = state_with_issue("failed");
        v["activeWork"]["issue:7"]["error"] = json!({ "message": "boom" });
        v["activeWork"]["issue:7"]["parallelExecution"] =
            json!({ "phases": [1, 2], "totalInGroup": 2, "startedAt": NOW });
        let mut state: TikiState = serde_json::from_value(v).unwrap();
        apply_work_action(&mut state, "issue:7", &WorkAction::Reset, NOW).unwrap();
        let out = serde_json::to_value(&state).unwrap();
        let e = &out["activeWork"]["issue:7"];
        assert_eq!(e["status"], "pending");
        assert_eq!(e["pipelineStep"], "GET");
        assert_eq!(e["lastActivity"], NOW);
        assert!(e.get("phase").is_none());
        assert!(e.get("parallelExecution").is_none());
        assert!(e.get("error").is_none());
    }

    #[test]
    fn releases_cannot_be_paused_or_reset() {
        let mut state: TikiState = serde_json::from_str(ALL_FIELDS).unwrap();
        for action in [WorkAction::Pause, WorkAction::Reset] {
            let err = apply_work_action(&mut state, "release:v1.2.0", &action, NOW).unwrap_err();
            assert!(err.contains("release"), "{}", err);
        }
    }

    /// SC4 (writer side): Remove leaves a tombstone the reconciler reads.
    #[test]
    fn remove_writes_a_tombstone() {
        let mut state: TikiState = serde_json::from_str(ALL_FIELDS).unwrap();
        apply_work_action(&mut state, "issue:43", &WorkAction::Remove, NOW).unwrap();
        assert!(!state.active_work.contains_key("issue:43"));
        let out = serde_json::to_value(&state).unwrap();
        assert_eq!(
            out["history"]["removed"],
            json!([
                { "workId": "issue:12", "removedAt": "2026-12-08T12:00:00.000Z" },
                { "workId": "issue:43", "removedAt": NOW }
            ])
        );
        // The rest of history is untouched.
        let fixture: Value = serde_json::from_str(ALL_FIELDS).unwrap();
        assert_eq!(out["history"]["recentIssues"], fixture["history"]["recentIssues"]);
        // Removing a missing entry is an error, not a silent no-op.
        assert!(apply_work_action(&mut state, "issue:43", &WorkAction::Remove, NOW).is_err());
    }

    #[test]
    fn tombstones_dedupe_by_work_id_and_expire() {
        let mut state: TikiState = serde_json::from_value(json!({
            "schemaVersion": 1,
            "activeWork": {},
            "history": { "removed": [
                { "workId": "issue:1", "removedAt": "2026-10-01T00:00:00.000Z" },
                { "workId": "issue:2", "removedAt": "2026-12-10T00:00:00.000Z" }
            ] }
        }))
        .unwrap();
        add_removal_tombstone(&mut state, "issue:2", NOW);
        let out = serde_json::to_value(&state).unwrap();
        assert_eq!(
            out["history"]["removed"],
            json!([{ "workId": "issue:2", "removedAt": NOW }]),
            "issue:1 expired (older than 30 days), issue:2 replaced by the newer tombstone"
        );
    }
}
