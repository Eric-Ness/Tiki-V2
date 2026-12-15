//! `.tiki/` file watcher (desktop read path).
//!
//! The watcher turns raw notify events into a small set of `tiki-file-changed`
//! events for the frontend. Since #309 it also recovers on its own:
//!
//! - **Paths are classified relative to the `.tiki` root**, so a project that
//!   lives under a folder named `backups`, `releases` or `research` still gets
//!   (correct) events.
//! - **`.tiki` itself is watched from its parent** (non-recursive), so deleting
//!   and recreating `.tiki` (git checkout, branch switch, restore) or swapping a
//!   new directory in by rename re-attaches the recursive watch and emits
//!   `rescan`.
//! - **Errors and rescan events trigger a full rescan** and a watcher restart.
//!   notify's Windows backend silently stops watching on unknown errors (for
//!   example a buffer overflow during a bulk git operation) and when the watched
//!   directory is deleted, without sending anything on the channel.
//! - **Heartbeat.** Every few seconds the loop fingerprints `.tiki` (names,
//!   sizes, mtimes). If the fingerprint changed but no event arrived for it, the
//!   watcher is presumed dead: it is restarted and `rescan` is emitted.
//!
//! The frontend adds its own 15 s fingerprint poll and focus re-read on top
//! (`get_tiki_fingerprint`), so a missed event is bounded even if all of the
//! above fails.

use notify::event::{EventKind, ModifyKind};
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::any::Any;
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter};

/// Global state for the watcher - allows switching projects
static WATCHER_STATE: OnceLock<Arc<Mutex<WatcherState>>> = OnceLock::new();

struct WatcherState {
    current_path: Option<PathBuf>,
    stop_signal: Option<Sender<()>>,
}

/// Get or initialize the watcher state
fn get_watcher_state() -> Arc<Mutex<WatcherState>> {
    WATCHER_STATE
        .get_or_init(|| {
            Arc::new(Mutex::new(WatcherState {
                current_path: None,
                stop_signal: None,
            }))
        })
        .clone()
}

/// Switch the watcher to a new project path. The new path does not need a
/// `.tiki` directory yet: the watcher waits for one to appear.
pub fn switch_watch_path(app_handle: AppHandle, new_path: PathBuf) -> Result<(), String> {
    let state = get_watcher_state();

    // Stop current watcher if running
    {
        let mut guard = state.lock().map_err(|e| e.to_string())?;
        if let Some(stop_tx) = guard.stop_signal.take() {
            let _ = stop_tx.send(());
        }
        guard.current_path = Some(new_path.clone());
    }

    // Start new watcher in a separate thread
    std::thread::spawn(move || {
        if let Err(e) = start_watcher_internal(app_handle, new_path) {
            log::error!("Failed to start watcher for new path: {}", e);
        }
    });

    Ok(())
}

/// Events emitted to the frontend when files change
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TikiFileEvent {
    StateChanged,
    PlanChanged { issue_number: u32 },
    ReleaseChanged { version: String },
    ResearchChanged { filename: String },
    /// Something happened that per-file events can't describe (watch error,
    /// notify rescan, `.tiki` or one of its folders replaced, watcher restart):
    /// re-read everything.
    Rescan,
}

/// Start watching the .tiki directory for changes (initial startup)
pub fn start_watcher(app_handle: AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let cwd = std::env::current_dir()?;

    // current_path holds the project ROOT (start_watcher_internal appends
    // `.tiki` itself). switch_watch_path stores the project root too, so the
    // supersede check can compare like-for-like (#224).
    {
        let state = get_watcher_state();
        let mut guard = state.lock().map_err(|e| e.to_string())?;
        guard.current_path = Some(cwd.clone());
    }

    start_watcher_internal(app_handle, cwd)
}

/// Wire the generic watch loop to the app: real notify watchers, Tauri emit,
/// and the global stop / supersede checks.
fn start_watcher_internal(
    app_handle: AppHandle,
    project_path: PathBuf,
) -> Result<(), Box<dyn std::error::Error>> {
    // Create stop channel
    let (stop_tx, stop_rx) = channel::<()>();
    {
        let state = get_watcher_state();
        if let Ok(mut guard) = state.lock() {
            guard.stop_signal = Some(stop_tx);
        };
    }

    let should_stop = || {
        if stop_rx.try_recv().is_ok() {
            log::info!("Received stop signal, stopping watcher for {:?}", project_path);
            return true;
        }
        // Self-terminate if a newer switch_watch_path has superseded us. The
        // stop_signal hand-off races with thread startup, so we ALSO consult
        // the authoritative current_path here (#224).
        let state = get_watcher_state();
        let superseded = state
            .lock()
            .map(|guard| is_superseded(guard.current_path.as_ref(), &project_path))
            .unwrap_or(false);
        if superseded {
            log::info!("Watcher for {:?} superseded by a project switch; stopping", project_path);
        }
        superseded
    };

    let emit = |file_event: TikiFileEvent| {
        log::info!("Tiki file changed: {:?}", file_event);
        if let Err(e) = app_handle.emit("tiki-file-changed", file_event) {
            log::error!("Failed to emit event: {}", e);
        }
    };

    run_watch_loop(&project_path, &LoopConfig::PRODUCTION, notify_watch, emit, should_stop);
    Ok(())
}

/// A raw notify message as delivered on the channel.
pub(crate) type RawEvent = Result<Event, notify::Error>;

/// Something that keeps a watch alive while held; dropping it stops the watch.
pub(crate) type WatchHandle = Box<dyn Any>;

/// Production watch factory: a real notify watcher feeding `tx`.
fn notify_watch(path: &Path, mode: RecursiveMode, tx: Sender<RawEvent>) -> Result<WatchHandle, String> {
    let mut watcher = RecommendedWatcher::new(tx, Config::default()).map_err(|e| e.to_string())?;
    watcher.watch(path, mode).map_err(|e| e.to_string())?;
    Ok(Box::new(watcher))
}

/// Timing knobs for the watch loop. Tests shrink them.
#[derive(Debug, Clone)]
pub(crate) struct LoopConfig {
    /// Trailing-edge debounce per logical target (#220).
    pub debounce: Duration,
    /// Channel poll interval: how often stop signals and pending flushes run.
    pub poll: Duration,
    /// How often the loop fingerprints `.tiki` to catch a dead watcher, and
    /// the minimum gap between attach retries.
    pub heartbeat: Duration,
}

impl LoopConfig {
    pub const PRODUCTION: LoopConfig = LoopConfig {
        debounce: Duration::from_millis(100),
        poll: Duration::from_millis(50),
        heartbeat: Duration::from_secs(5),
    };
}

/// The watch loop. Runs until `should_stop` returns true.
///
/// `watch` creates a watch on a path and returns a handle that keeps it alive;
/// `emit` receives the debounced events. Both are injected so the recovery
/// logic can be tested against a real temp dir and against a watcher that
/// never delivers anything.
pub(crate) fn run_watch_loop<W, E, S>(
    project_path: &Path,
    cfg: &LoopConfig,
    mut watch: W,
    mut emit: E,
    mut should_stop: S,
) where
    W: FnMut(&Path, RecursiveMode, Sender<RawEvent>) -> Result<WatchHandle, String>,
    E: FnMut(TikiFileEvent),
    S: FnMut() -> bool,
{
    let tiki_path = project_path.join(".tiki");
    let (tx, rx) = channel::<RawEvent>();

    // Parent watch (non-recursive on the project root): sees `.tiki` itself
    // being created, removed or renamed, which the recursive watch can't
    // report reliably on Windows.
    let mut root_watch: Option<WatchHandle> = None;
    let mut tiki_watch: Option<WatchHandle> = None;
    let mut need_restart = true;
    let mut ever_attached = false;
    let mut tiki_present = tiki_path.is_dir();
    let mut next_attach_attempt = Instant::now();
    let mut next_heartbeat = Instant::now() + cfg.heartbeat;
    let mut last_fingerprint: Option<TikiFingerprint> = None;
    let mut events_since_heartbeat: usize = 0;

    // Trailing-edge debounce: one atomic write is 3-5 raw events, and a burst of
    // state.mjs writes lands several in quick succession. Coalesce per logical
    // target and emit only after it goes quiet, so the frontend always reads the
    // FINAL state of a burst (#220).
    let mut pending: HashMap<String, (TikiFileEvent, Instant)> = HashMap::new();
    let queue = |pending: &mut HashMap<String, (TikiFileEvent, Instant)>, ev: TikiFileEvent| {
        pending.insert(debounce_key(&ev), (ev, Instant::now()));
    };

    if !tiki_present {
        log::info!("Waiting for .tiki directory to be created at {:?}...", tiki_path);
    }

    loop {
        if should_stop() {
            break;
        }

        let now = Instant::now();

        // .tiki vanished (deleted, or renamed away): drop the dead watch and
        // tell the frontend so it clears instead of showing old data.
        let present_now = tiki_path.is_dir();
        if tiki_present && !present_now {
            log::info!(".tiki directory disappeared at {:?}; waiting for it to return", tiki_path);
            tiki_watch = None;
            need_restart = true;
            queue(&mut pending, TikiFileEvent::Rescan);
        }
        tiki_present = present_now;

        // (Re)attach watches, throttled so a persistent failure isn't a hot loop.
        if now >= next_attach_attempt && (root_watch.is_none() || (tiki_present && (need_restart || tiki_watch.is_none()))) {
            next_attach_attempt = now + cfg.heartbeat;
            if root_watch.is_none() && project_path.is_dir() {
                match watch(project_path, RecursiveMode::NonRecursive, tx.clone()) {
                    Ok(handle) => root_watch = Some(handle),
                    Err(e) => log::warn!("Could not watch project root {:?}: {}", project_path, e),
                }
            }
            if tiki_present && (need_restart || tiki_watch.is_none()) {
                tiki_watch = None;
                match watch(&tiki_path, RecursiveMode::Recursive, tx.clone()) {
                    Ok(handle) => {
                        tiki_watch = Some(handle);
                        need_restart = false;
                        log::info!("Watching .tiki directory for changes: {:?}", tiki_path);
                        // Anything could have changed while we weren't watching.
                        if ever_attached {
                            queue(&mut pending, TikiFileEvent::Rescan);
                        }
                        ever_attached = true;
                        last_fingerprint = Some(tiki_fingerprint(&tiki_path, false));
                        events_since_heartbeat = 0;
                        next_heartbeat = now + cfg.heartbeat;
                    }
                    Err(e) => log::warn!("Could not watch {:?}: {}", tiki_path, e),
                }
            }
        }

        // Heartbeat: a fingerprint change with no events means the watch died
        // without telling us (notify's Windows backend does this).
        if tiki_watch.is_some() && now >= next_heartbeat {
            let fingerprint = tiki_fingerprint(&tiki_path, false);
            if last_fingerprint.as_ref() != Some(&fingerprint) && events_since_heartbeat == 0 {
                log::warn!("Watcher missed changes in {:?}; restarting it", tiki_path);
                need_restart = true;
                next_attach_attempt = now;
                queue(&mut pending, TikiFileEvent::Rescan);
            }
            last_fingerprint = Some(fingerprint);
            events_since_heartbeat = 0;
            next_heartbeat = now + cfg.heartbeat;
        }

        match rx.recv_timeout(cfg.poll) {
            Ok(Ok(event)) => {
                if touches_tiki_root(&tiki_path, &event) {
                    // .tiki itself was created, removed or renamed: the old
                    // recursive watch (if any) points at a dead directory.
                    need_restart = true;
                    next_attach_attempt = Instant::now();
                    queue(&mut pending, TikiFileEvent::Rescan);
                }
                if event.need_rescan() || matches!(event.kind, EventKind::Other) {
                    queue(&mut pending, TikiFileEvent::Rescan);
                }
                if event.paths.iter().any(|p| is_inside(&tiki_path, p)) {
                    events_since_heartbeat += 1;
                }
                for file_event in classify_event(&tiki_path, &event) {
                    queue(&mut pending, file_event);
                }
            }
            Ok(Err(e)) => {
                // notify may have stopped watching. Rebuild both watches and
                // re-read everything.
                log::warn!("Watch error, restarting watcher: {:?}", e);
                root_watch = None;
                need_restart = true;
                next_attach_attempt = Instant::now();
                queue(&mut pending, TikiFileEvent::Rescan);
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                // Can't happen while we hold `tx`, but don't spin if it does.
                log::error!("Watcher channel disconnected");
                break;
            }
        }

        flush_quiet_events(&mut pending, cfg.debounce, &mut emit);
    }

    drop(tiki_watch);
    drop(root_watch);
}

/// Stable debounce key per logical event target. Different targets debounce
/// independently so a fast plan write right after a state write isn't dropped.
fn debounce_key(file_event: &TikiFileEvent) -> String {
    match file_event {
        TikiFileEvent::StateChanged => "state".to_string(),
        TikiFileEvent::PlanChanged { issue_number } => format!("plan-{}", issue_number),
        TikiFileEvent::ReleaseChanged { version } => format!("release-{}", version),
        TikiFileEvent::ResearchChanged { filename } => format!("research-{}", filename),
        TikiFileEvent::Rescan => "rescan".to_string(),
    }
}

/// Trailing-edge readiness check (pure, testable). Returns the keys whose last
/// raw notify activity is at least `debounce` before `now` — these targets have
/// gone quiet, so their final coalesced state is ready to emit.
fn quiet_keys(
    pending: &HashMap<String, (TikiFileEvent, Instant)>,
    now: Instant,
    debounce: Duration,
) -> Vec<String> {
    let mut keys = Vec::new();
    for (key, (_event, last)) in pending.iter() {
        if now.duration_since(*last) >= debounce {
            keys.push(key.clone());
        }
    }
    keys
}

/// Emit (and remove) every pending event that has gone quiet for `debounce`, so
/// the frontend receives one event reflecting the FINAL state of a write burst.
fn flush_quiet_events<E: FnMut(TikiFileEvent)>(
    pending: &mut HashMap<String, (TikiFileEvent, Instant)>,
    debounce: Duration,
    emit: &mut E,
) {
    if pending.is_empty() {
        return;
    }
    for key in quiet_keys(pending, Instant::now(), debounce) {
        if let Some((file_event, _)) = pending.remove(&key) {
            emit(file_event);
        }
    }
}

/// A watcher is superseded when the authoritative `current_path` no longer
/// points at the project this watcher was started for (a newer
/// `switch_watch_path` won). `None` means no active path is recorded yet — don't
/// self-terminate. Pure and unit-testable (the threaded race-fix for #224).
fn is_superseded(current: Option<&PathBuf>, mine: &PathBuf) -> bool {
    match current {
        Some(p) => p != mine,
        None => false,
    }
}

/// True when the event is about `.tiki` itself appearing, disappearing or being
/// renamed. Plain modifications of the directory entry (Windows reports one
/// whenever something inside changes) don't count.
fn touches_tiki_root(tiki_path: &Path, event: &Event) -> bool {
    is_structural(&event.kind) && event.paths.iter().any(|p| p == tiki_path)
}

/// Create, remove or rename: the kinds that change which files exist.
fn is_structural(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))
    )
}

fn is_inside(tiki_path: &Path, path: &Path) -> bool {
    path.strip_prefix(tiki_path)
        .map(|rel| rel.components().next().is_some())
        .unwrap_or(false)
}

/// Map a raw notify event to the Tiki events it implies.
fn classify_event(tiki_path: &Path, event: &Event) -> Vec<TikiFileEvent> {
    if !matches!(
        event.kind,
        EventKind::Modify(_) | EventKind::Create(_) | EventKind::Remove(_)
    ) {
        return Vec::new();
    }
    let structural = is_structural(&event.kind);
    let mut out = Vec::new();
    for path in &event.paths {
        if let Some(ev) = classify_path(tiki_path, path, structural) {
            if !out.contains(&ev) {
                out.push(ev);
            }
        }
    }
    out
}

/// Classify one path by its components RELATIVE to the `.tiki` root, so the
/// folders the project itself lives under (`.../backups/myproj`) never matter.
/// `structural` is true for create/remove/rename events.
fn classify_path(tiki_path: &Path, path: &Path, structural: bool) -> Option<TikiFileEvent> {
    let rel = path.strip_prefix(tiki_path).ok()?;
    let parts: Vec<&str> = rel
        .components()
        .map(|c| match c {
            Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?;
    let name = *parts.last()?;

    // Temp files from atomic writes and the state.mjs write lock (#224).
    if name.ends_with(".tmp") || name.ends_with(".lock") {
        return None;
    }

    match parts.as_slice() {
        ["backups", ..] => None,
        ["state.json"] => Some(TikiFileEvent::StateChanged),
        // A whole folder created, removed or swapped in (git checkout, bulk mv):
        // per-file events may not follow, so re-read everything.
        ["plans"] | ["plans", "archive"] | ["releases"] | ["releases", "archive"] | ["research"]
            if structural =>
        {
            Some(TikiFileEvent::Rescan)
        }
        ["plans", .., file] => file
            .strip_prefix("issue-")
            .and_then(|s| s.strip_suffix(".json"))
            .and_then(|n| n.parse::<u32>().ok())
            .map(|issue_number| TikiFileEvent::PlanChanged { issue_number }),
        ["releases", .., file] => file.strip_suffix(".json").map(|version| TikiFileEvent::ReleaseChanged {
            version: version.to_string(),
        }),
        ["research", file] if file.ends_with(".md") => Some(TikiFileEvent::ResearchChanged {
            filename: file.to_string(),
        }),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Fingerprint: cheap change detection for the heartbeat and the frontend poll.
// ---------------------------------------------------------------------------

/// A summary of `.tiki`'s watched files. Each field is a hash of the relevant
/// files' names, sizes and mtimes (plus the content of state.json when
/// `hash_state_content` is set, so a same-size edit inside one mtime tick is
/// still seen). Equal fingerprints mean nothing the desktop reads has changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TikiFingerprint {
    pub exists: bool,
    pub state: String,
    pub plans: String,
    pub releases: String,
    pub research: String,
}

pub(crate) fn tiki_fingerprint(tiki_path: &Path, hash_state_content: bool) -> TikiFingerprint {
    if !tiki_path.is_dir() {
        return TikiFingerprint::default();
    }
    let state_file = tiki_path.join("state.json");
    let state = {
        let mut h = DefaultHasher::new();
        hash_file_meta(&state_file, &mut h);
        if hash_state_content {
            if let Ok(bytes) = std::fs::read(&state_file) {
                bytes.hash(&mut h);
            }
        }
        format!("{:016x}", h.finish())
    };
    TikiFingerprint {
        exists: true,
        state,
        plans: hash_dirs(&[tiki_path.join("plans"), tiki_path.join("plans").join("archive")], "json"),
        releases: hash_dirs(
            &[tiki_path.join("releases"), tiki_path.join("releases").join("archive")],
            "json",
        ),
        research: hash_dirs(&[tiki_path.join("research")], "md"),
    }
}

fn hash_file_meta(path: &Path, h: &mut DefaultHasher) {
    match std::fs::metadata(path) {
        Ok(meta) => {
            true.hash(h);
            meta.len().hash(h);
            meta.modified()
                .ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .hash(h);
        }
        Err(_) => false.hash(h),
    }
}

fn hash_dirs(dirs: &[PathBuf], ext: &str) -> String {
    let mut h = DefaultHasher::new();
    for dir in dirs {
        let mut names: Vec<PathBuf> = match std::fs::read_dir(dir) {
            Ok(entries) => entries
                .filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| p.extension().and_then(|x| x.to_str()) == Some(ext))
                .collect(),
            Err(_) => Vec::new(),
        };
        names.sort();
        dir.hash(&mut h);
        for path in names {
            path.file_name().hash(&mut h);
            hash_file_meta(&path, &mut h);
        }
    }
    format!("{:016x}", h.finish())
}

/// Fingerprint the project's `.tiki` for the frontend's resync poll (#309).
/// The poll compares this against the last value it saw and re-reads only the
/// parts that changed, so edits made while the watcher is down are picked up.
#[tauri::command]
pub fn get_tiki_fingerprint(tiki_path: Option<String>) -> Result<TikiFingerprint, String> {
    let path = match tiki_path {
        Some(p) => PathBuf::from(p),
        None => std::env::current_dir().map_err(|e| e.to_string())?.join(".tiki"),
    };
    Ok(tiki_fingerprint(&path, true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{CreateKind, DataChange, Flag, RemoveKind, RenameMode};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc::Receiver;

    #[test]
    fn quiet_keys_excludes_active_and_includes_aged() {
        let now = Instant::now();
        let debounce = Duration::from_millis(100);
        let mut pending: HashMap<String, (TikiFileEvent, Instant)> = HashMap::new();
        // Last touched 200ms ago → quiet → ready to emit.
        pending.insert(
            "state".to_string(),
            (TikiFileEvent::StateChanged, now - Duration::from_millis(200)),
        );
        // Last touched 10ms ago → burst still in flight → NOT ready.
        pending.insert(
            "plan-1".to_string(),
            (
                TikiFileEvent::PlanChanged { issue_number: 1 },
                now - Duration::from_millis(10),
            ),
        );
        let ready = quiet_keys(&pending, now, debounce);
        assert_eq!(ready, vec!["state".to_string()]);
    }

    #[test]
    fn is_superseded_detects_project_switch() {
        let a = PathBuf::from("/proj/a");
        let b = PathBuf::from("/proj/b");
        assert!(!is_superseded(Some(&a), &a));
        assert!(is_superseded(Some(&b), &a));
        assert!(!is_superseded(None, &a));
    }

    #[test]
    fn trailing_edge_emits_only_after_burst_goes_quiet() {
        let now = Instant::now();
        let debounce = Duration::from_millis(100);
        let mut pending: HashMap<String, (TikiFileEvent, Instant)> = HashMap::new();
        pending.insert(
            "state".to_string(),
            (TikiFileEvent::StateChanged, now - Duration::from_millis(5)),
        );
        assert!(quiet_keys(&pending, now, debounce).is_empty());
        let later = now + Duration::from_millis(150);
        assert_eq!(quiet_keys(&pending, later, debounce), vec!["state".to_string()]);
    }

    // --- Path classification (relative to the .tiki root) ---

    fn ev(kind: EventKind, path: PathBuf) -> Event {
        Event::new(kind).add_path(path)
    }

    fn modify() -> EventKind {
        EventKind::Modify(ModifyKind::Data(DataChange::Any))
    }

    #[test]
    fn project_under_a_backups_folder_still_gets_events() {
        // The old filter tested ABSOLUTE components, so this project got nothing.
        let tiki = PathBuf::from("/home/me/backups/myproj/.tiki");
        assert_eq!(
            classify_event(&tiki, &ev(modify(), tiki.join("state.json"))),
            vec![TikiFileEvent::StateChanged]
        );
        assert_eq!(
            classify_event(&tiki, &ev(modify(), tiki.join("plans").join("issue-7.json"))),
            vec![TikiFileEvent::PlanChanged { issue_number: 7 }]
        );
        // .tiki/backups itself is still ignored.
        assert!(classify_event(&tiki, &ev(modify(), tiki.join("backups").join("state.json"))).is_empty());
    }

    #[test]
    fn releases_and_research_ancestors_do_not_misclassify() {
        // Old filter: any `releases` component made state.json a "release".
        let tiki = PathBuf::from("/work/releases/research/proj/.tiki");
        assert_eq!(
            classify_event(&tiki, &ev(modify(), tiki.join("state.json"))),
            vec![TikiFileEvent::StateChanged]
        );
        // A non-.md file under a `research` ancestor is not research.
        assert!(classify_event(&tiki, &ev(modify(), tiki.join("config.json"))).is_empty());
        assert_eq!(
            classify_event(&tiki, &ev(modify(), tiki.join("releases").join("archive").join("v1.2.json"))),
            vec![TikiFileEvent::ReleaseChanged { version: "v1.2".into() }]
        );
        assert_eq!(
            classify_event(&tiki, &ev(modify(), tiki.join("research").join("auth.md"))),
            vec![TikiFileEvent::ResearchChanged { filename: "auth.md".into() }]
        );
    }

    #[test]
    fn temp_lock_and_foreign_paths_are_ignored() {
        let tiki = PathBuf::from("/p/.tiki");
        assert!(classify_event(&tiki, &ev(modify(), tiki.join("state.json.tmp"))).is_empty());
        assert!(classify_event(&tiki, &ev(modify(), tiki.join("state.json.lock"))).is_empty());
        assert!(classify_event(&tiki, &ev(modify(), PathBuf::from("/p/README.md"))).is_empty());
        // Nested state.json is not THE state file.
        assert!(classify_event(&tiki, &ev(modify(), tiki.join("plans").join("state.json"))).is_empty());
    }

    #[test]
    fn folder_swaps_rescan_but_folder_mtime_bumps_do_not() {
        let tiki = PathBuf::from("/p/.tiki");
        assert_eq!(
            classify_event(&tiki, &ev(EventKind::Remove(RemoveKind::Folder), tiki.join("plans"))),
            vec![TikiFileEvent::Rescan]
        );
        assert_eq!(
            classify_event(
                &tiki,
                &ev(EventKind::Modify(ModifyKind::Name(RenameMode::To)), tiki.join("releases"))
            ),
            vec![TikiFileEvent::Rescan]
        );
        // Windows reports Modify(Any) on a folder whenever a child changes.
        assert!(classify_event(&tiki, &ev(EventKind::Modify(ModifyKind::Any), tiki.join("plans"))).is_empty());
    }

    #[test]
    fn tiki_root_create_remove_rename_is_detected() {
        let tiki = PathBuf::from("/p/.tiki");
        assert!(touches_tiki_root(&tiki, &ev(EventKind::Create(CreateKind::Folder), tiki.clone())));
        assert!(touches_tiki_root(&tiki, &ev(EventKind::Remove(RemoveKind::Any), tiki.clone())));
        assert!(touches_tiki_root(
            &tiki,
            &ev(EventKind::Modify(ModifyKind::Name(RenameMode::To)), tiki.clone())
        ));
        assert!(!touches_tiki_root(&tiki, &ev(EventKind::Modify(ModifyKind::Any), tiki.clone())));
        assert!(!touches_tiki_root(&tiki, &ev(EventKind::Create(CreateKind::Any), tiki.join("state.json"))));
    }

    #[test]
    fn rescan_flag_is_recognised() {
        let event = Event::new(EventKind::Other).set_flag(Flag::Rescan);
        assert!(event.need_rescan());
    }

    #[test]
    fn rescan_event_serializes_for_the_frontend() {
        assert_eq!(serde_json::to_value(TikiFileEvent::Rescan).unwrap(), serde_json::json!({ "type": "rescan" }));
    }

    // --- Fingerprint ---

    fn temp_project(tag: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("tiki-watch-{}-{}-{}", tag, std::process::id(), nanos));
        std::fs::create_dir_all(dir.join(".tiki").join("plans")).unwrap();
        std::fs::create_dir_all(dir.join(".tiki").join("releases")).unwrap();
        std::fs::write(dir.join(".tiki").join("state.json"), r#"{"activeWork":{}}"#).unwrap();
        dir
    }

    #[test]
    fn fingerprint_tracks_each_area_and_state_content() {
        let proj = temp_project("fp");
        let tiki = proj.join(".tiki");
        let a = tiki_fingerprint(&tiki, true);
        assert!(a.exists);

        // Same size, content differs: caught by the content hash even if the
        // mtime tick doesn't move.
        std::fs::write(tiki.join("state.json"), r#"{"activeWork":[]}"#).unwrap();
        let b = tiki_fingerprint(&tiki, true);
        assert_ne!(a.state, b.state);
        assert_eq!(a.plans, b.plans);

        std::fs::write(tiki.join("plans").join("issue-1.json"), "{}").unwrap();
        let c = tiki_fingerprint(&tiki, true);
        assert_ne!(b.plans, c.plans);
        assert_eq!(b.releases, c.releases);

        std::fs::write(tiki.join("releases").join("v1.json"), "{}").unwrap();
        let d = tiki_fingerprint(&tiki, true);
        assert_ne!(c.releases, d.releases);

        std::fs::remove_dir_all(&tiki).unwrap();
        assert_eq!(tiki_fingerprint(&tiki, true), TikiFingerprint::default());
        let _ = std::fs::remove_dir_all(&proj);
    }

    // --- Live watch loop against a temp dir ---

    struct LiveLoop {
        rx: Receiver<TikiFileEvent>,
        stop: Arc<AtomicBool>,
        attaches: Arc<AtomicUsize>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl LiveLoop {
        /// Wait (polling, generous timeout) for an event matching `pred`.
        fn wait_for(&self, what: &str, pred: impl Fn(&TikiFileEvent) -> bool) {
            let deadline = Instant::now() + Duration::from_secs(20);
            while Instant::now() < deadline {
                if let Ok(ev) = self.rx.recv_timeout(Duration::from_millis(100)) {
                    if pred(&ev) {
                        return;
                    }
                }
            }
            panic!("timed out waiting for {}", what);
        }

        /// Drain anything already queued so the next wait sees only new events.
        fn settle(&self) {
            std::thread::sleep(Duration::from_millis(400));
            while self.rx.try_recv().is_ok() {}
        }
    }

    impl Drop for LiveLoop {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }

    fn test_config() -> LoopConfig {
        LoopConfig {
            debounce: Duration::from_millis(60),
            poll: Duration::from_millis(20),
            heartbeat: Duration::from_millis(300),
        }
    }

    /// Run the loop on `proj` with the given watch factory.
    fn spawn_loop<W>(proj: &Path, mut watch: W) -> LiveLoop
    where
        W: FnMut(&Path, RecursiveMode, Sender<RawEvent>) -> Result<WatchHandle, String> + Send + 'static,
    {
        let (etx, erx) = channel();
        let stop = Arc::new(AtomicBool::new(false));
        let attaches = Arc::new(AtomicUsize::new(0));
        let (stop2, attaches2, proj2) = (stop.clone(), attaches.clone(), proj.to_path_buf());
        let thread = std::thread::spawn(move || {
            run_watch_loop(
                &proj2,
                &test_config(),
                |path: &Path, mode: RecursiveMode, tx: Sender<RawEvent>| {
                    if mode == RecursiveMode::Recursive {
                        attaches2.fetch_add(1, Ordering::SeqCst);
                    }
                    watch(path, mode, tx)
                },
                move |e| {
                    let _ = etx.send(e);
                },
                || stop2.load(Ordering::SeqCst),
            )
        });
        let live = LiveLoop { rx: erx, stop, attaches, thread: Some(thread) };
        // Let the watches attach before the test mutates anything.
        let deadline = Instant::now() + Duration::from_secs(10);
        while live.attaches.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        live.settle();
        live
    }

    fn write_state(tiki: &Path, body: &str) {
        std::fs::write(tiki.join("state.json"), body).unwrap();
    }

    #[test]
    fn live_rename_over_state_json_produces_a_reload() {
        let proj = temp_project("rename");
        let tiki = proj.join(".tiki");
        let live = spawn_loop(&proj, notify_watch);

        // Atomic write as state.mjs does it: temp file, then rename over.
        let tmp = tiki.join("state.json.tmp");
        std::fs::write(&tmp, r#"{"activeWork":{"issue:1":{}}}"#).unwrap();
        std::fs::rename(&tmp, tiki.join("state.json")).unwrap();
        live.wait_for("stateChanged after rename-over", |e| *e == TikiFileEvent::StateChanged);

        drop(live);
        let _ = std::fs::remove_dir_all(&proj);
    }

    #[test]
    fn live_delete_and_recreate_tiki_produces_a_reload_and_reattaches() {
        let proj = temp_project("recreate");
        let tiki = proj.join(".tiki");
        let live = spawn_loop(&proj, notify_watch);

        std::fs::remove_dir_all(&tiki).unwrap();
        live.wait_for("rescan after .tiki deleted", |e| *e == TikiFileEvent::Rescan);

        std::fs::create_dir_all(&tiki).unwrap();
        write_state(&tiki, r#"{"activeWork":{}}"#);
        live.wait_for("reload after .tiki recreated", |e| {
            matches!(e, TikiFileEvent::Rescan | TikiFileEvent::StateChanged)
        });

        // The new directory is really being watched: a later edit arrives.
        live.settle();
        write_state(&tiki, r#"{"activeWork":{"issue:2":{}}}"#);
        live.wait_for("stateChanged in recreated .tiki", |e| *e == TikiFileEvent::StateChanged);
        assert!(live.attaches.load(Ordering::SeqCst) >= 2, "recursive watch was re-created");

        drop(live);
        let _ = std::fs::remove_dir_all(&proj);
    }

    #[test]
    fn live_tiki_swapped_in_by_rename_produces_a_reload_and_reattaches() {
        let proj = temp_project("swap");
        let tiki = proj.join(".tiki");
        let staged = proj.join(".tiki-new");
        std::fs::create_dir_all(&staged).unwrap();
        std::fs::write(staged.join("state.json"), r#"{"activeWork":{}}"#).unwrap();
        let live = spawn_loop(&proj, notify_watch);

        // Rename the old .tiki away and a staged directory into its place.
        std::fs::rename(&tiki, proj.join(".tiki-old")).unwrap();
        std::fs::rename(&staged, &tiki).unwrap();
        live.wait_for("rescan after .tiki swapped", |e| *e == TikiFileEvent::Rescan);

        live.settle();
        write_state(&tiki, r#"{"activeWork":{"issue:3":{}}}"#);
        live.wait_for("stateChanged in swapped-in .tiki", |e| *e == TikiFileEvent::StateChanged);

        drop(live);
        let _ = std::fs::remove_dir_all(&proj);
    }

    #[test]
    fn live_project_under_backups_folder_gets_events() {
        let nanos = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos();
        let proj = std::env::temp_dir()
            .join(format!("tiki-watch-bk-{}-{}", std::process::id(), nanos))
            .join("backups")
            .join("proj");
        std::fs::create_dir_all(proj.join(".tiki")).unwrap();
        write_state(&proj.join(".tiki"), "{}");
        let live = spawn_loop(&proj, notify_watch);

        write_state(&proj.join(".tiki"), r#"{"activeWork":{}}"#);
        live.wait_for("stateChanged under a backups ancestor", |e| *e == TikiFileEvent::StateChanged);

        drop(live);
        let _ = std::fs::remove_dir_all(proj.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn heartbeat_restarts_a_watcher_that_silently_died() {
        // A "watcher" that never delivers anything, like notify's Windows
        // backend after an unknown error. The heartbeat must notice the
        // fingerprint moving with no events, restart, and emit a rescan.
        let proj = temp_project("dead");
        let tiki = proj.join(".tiki");
        let live = spawn_loop(&proj, |_p: &Path, _m: RecursiveMode, _tx: Sender<RawEvent>| {
            Ok(Box::new(()) as WatchHandle)
        });
        let before = live.attaches.load(Ordering::SeqCst);

        std::fs::write(tiki.join("plans").join("issue-9.json"), "{}").unwrap();
        live.wait_for("rescan from heartbeat", |e| *e == TikiFileEvent::Rescan);
        let deadline = Instant::now() + Duration::from_secs(10);
        while live.attaches.load(Ordering::SeqCst) <= before && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(live.attaches.load(Ordering::SeqCst) > before, "watcher was restarted");

        drop(live);
        let _ = std::fs::remove_dir_all(&proj);
    }

    #[test]
    fn watch_errors_and_rescan_events_trigger_a_full_rescan_and_restart() {
        let proj = temp_project("err");
        let sent = Arc::new(AtomicBool::new(false));
        let sent2 = sent.clone();
        let live = spawn_loop(&proj, move |_p: &Path, mode: RecursiveMode, tx: Sender<RawEvent>| {
            // The first recursive watch reports an error once (after the test
            // has settled), then a notify rescan event.
            if mode == RecursiveMode::Recursive && !sent2.swap(true, Ordering::SeqCst) {
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(800));
                    let _ = tx.send(Err(notify::Error::generic("simulated overflow")));
                    std::thread::sleep(Duration::from_millis(400));
                    let _ = tx.send(Ok(Event::new(EventKind::Other).set_flag(Flag::Rescan)));
                });
            }
            Ok(Box::new(()) as WatchHandle)
        });
        let before = live.attaches.load(Ordering::SeqCst);
        live.wait_for("rescan after watch error", |e| *e == TikiFileEvent::Rescan);
        live.wait_for("rescan after notify rescan flag", |e| *e == TikiFileEvent::Rescan);
        assert!(live.attaches.load(Ordering::SeqCst) > before, "watcher was restarted after the error");

        drop(live);
        let _ = std::fs::remove_dir_all(&proj);
    }

    #[test]
    fn loop_waits_for_tiki_to_appear() {
        let nanos = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos();
        let proj = std::env::temp_dir().join(format!("tiki-watch-wait-{}-{}", std::process::id(), nanos));
        std::fs::create_dir_all(&proj).unwrap();
        let (etx, erx) = channel();
        let stop = Arc::new(AtomicBool::new(false));
        let (stop2, proj2) = (stop.clone(), proj.clone());
        let t = std::thread::spawn(move || {
            run_watch_loop(&proj2, &test_config(), notify_watch, move |e| { let _ = etx.send(e); }, || {
                stop2.load(Ordering::SeqCst)
            })
        });
        std::thread::sleep(Duration::from_millis(300));
        std::fs::create_dir_all(proj.join(".tiki")).unwrap();
        // Give the attach a moment, then write.
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut got = false;
        let mut n = 0;
        while Instant::now() < deadline && !got {
            n += 1;
            write_state(&proj.join(".tiki"), &format!("{{\"n\":{}}}", n));
            if let Ok(e) = erx.recv_timeout(Duration::from_millis(500)) {
                got = matches!(e, TikiFileEvent::StateChanged | TikiFileEvent::Rescan);
            }
        }
        stop.store(true, Ordering::SeqCst);
        let _ = t.join();
        assert!(got, "events flow once .tiki appears");
        let _ = std::fs::remove_dir_all(&proj);
    }
}
