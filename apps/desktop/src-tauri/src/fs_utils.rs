use serde::de::DeserializeOwned;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Read and JSON-parse a file with retry tolerance for atomic-write races.
///
/// Returns `Ok(None)` immediately if the path doesn't exist (the legitimate
/// missing-file case — fresh project, plan not yet written, etc.).
///
/// If the path exists at entry, attempts up to 3 reads with 25ms backoff. The
/// retry covers transient failures during atomic writes:
/// - File momentarily missing between Windows MoveFileEx steps
/// - ERROR_SHARING_VIOLATION while a writer holds the file
/// - Partial JSON observable in unusual filesystem states
///
/// Worst-case added latency is ~50ms in the racy path; zero in the common
/// success path.
pub fn read_json_resilient<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    if !path.exists() {
        return Ok(None);
    }

    const MAX_ATTEMPTS: u32 = 3;
    const RETRY_DELAY: Duration = Duration::from_millis(25);

    let mut attempt = 1;
    loop {
        let read = std::fs::read_to_string(path)
            .map_err(|e| format!("read error (attempt {}): {}", attempt, e))
            .and_then(|c| {
                serde_json::from_str(&c).map_err(|e| format!("parse error (attempt {}): {}", attempt, e))
            });
        match read {
            Ok(parsed) => return Ok(Some(parsed)),
            Err(e) => {
                log::warn!("read_json_resilient on {:?}: {}", path, e);
                if attempt == MAX_ATTEMPTS {
                    return Err(e);
                }
            }
        }
        attempt += 1;
        std::thread::sleep(RETRY_DELAY);
    }
}

/// `map_err(failed("Failed to X"))`: the error's text after what was attempted.
pub(crate) fn failed<E: std::fmt::Display>(what: &str) -> impl FnOnce(E) -> String + '_ {
    move |e| format!("{}: {}", what, e)
}

/// Atomically write `value` as pretty JSON.
pub fn write_json<T: serde::Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let content = serde_json::to_string_pretty(value).map_err(failed("Failed to serialize"))?;
    atomic_write(path, &content)
}

/// Per-process counter so two writes in the same nanosecond still get
/// different temp names.
static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A temp-file path next to `path` that no other writer will pick (#311).
///
/// Every writer used to share `state.json.tmp`, so two writers could truncate
/// each other's half-written temp file. The name carries the pid, a timestamp
/// and a counter, and still ends in `.tmp` so the watcher ignores it and
/// `cleanup_stale_tmp_files` sweeps leftovers.
pub fn unique_tmp_path(path: &Path) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    path.with_file_name(format!("{}.{}.{:x}.{}.tmp", name, std::process::id(), nanos, n))
}

/// Backoff (ms) between rename attempts when Windows refuses the rename
/// because a reader has the target open (PermissionDenied / sharing violation).
const RENAME_BACKOFF_MS: [u64; 6] = [10, 20, 40, 80, 160, 320];

/// Run `rename`, with a short retry on the transient Windows errors a concurrent
/// reader causes. Other errors fail at once.
fn rename_with_retry(mut rename: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    let mut attempt = 0;
    loop {
        match rename() {
            Ok(()) => return Ok(()),
            Err(e) => {
                // 32 = ERROR_SHARING_VIOLATION, 33 = ERROR_LOCK_VIOLATION
                let in_use = matches!(e.raw_os_error(), Some(32 | 33));
                let transient = in_use || e.kind() == std::io::ErrorKind::PermissionDenied;
                if !transient || attempt >= RENAME_BACKOFF_MS.len() {
                    return Err(e);
                }
                std::thread::sleep(Duration::from_millis(RENAME_BACKOFF_MS[attempt]));
                attempt += 1;
            }
        }
    }
}

/// Atomically write content to a file by writing to a uniquely named `.tmp`
/// sibling first, `fsync`ing it, then renaming. The fsync closes the
/// durability window where power loss between write and rename could revert
/// the file to its pre-write state (some kernels buffer the write but commit
/// the rename, or the rename is reordered ahead of the data in the journal).
pub fn atomic_write(path: &Path, content: &str) -> Result<(), String> {
    let tmp_path = unique_tmp_path(path);

    // Write + fsync the temp file so its bytes are durable on disk before
    // we expose it via rename. Without this, the rename can land before the
    // data, leaving an empty/partial state.json after a crash or power loss.
    let written = std::fs::File::create(&tmp_path).and_then(|mut file| {
        file.write_all(content.as_bytes())?;
        file.sync_all()
    }); // file handle drops here, closing it before rename
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Failed to write temp file {:?}: {}", tmp_path, e));
    }

    // Atomic rename (overwrites target on Windows via MoveFileEx internally)
    if let Err(e) = rename_with_retry(|| std::fs::rename(&tmp_path, path)) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Failed to rename {:?} -> {:?}: {}", tmp_path, path, e));
    }

    Ok(())
}

/// Lock-file timings, matching `withStateLock` in `packages/framework/scripts/state.mjs`.
const LOCK_STALE: Duration = Duration::from_secs(10);
const LOCK_MAX_WAIT: Duration = Duration::from_secs(5);
const LOCK_RETRY: Duration = Duration::from_millis(25);

/// Removes the lock file when the holder is done, also on early return or panic.
struct StateLockGuard {
    path: PathBuf,
}

impl Drop for StateLockGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Run `f` while holding `<tiki_path>/state.json.lock`, the same cross-process
/// lock `state.mjs` and the reconciler take (#224). Serializing the whole
/// read-modify-write is what stops a desktop write and a framework write from
/// losing each other's change (#311). A lock older than 10 s is treated as
/// left behind by a dead process and taken over; after 5 s of waiting the call
/// fails instead of writing unlocked.
pub fn with_state_lock<T>(
    tiki_path: &Path,
    f: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    with_state_lock_opts(tiki_path, LOCK_MAX_WAIT, LOCK_STALE, f)
}

/// Create the lock file; fails when it exists.
fn create_lock(lock_path: &Path) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(lock_path)?;
    let _ = write!(file, "{}", std::process::id());
    Ok(())
}

fn with_state_lock_opts<T>(
    tiki_path: &Path,
    max_wait: Duration,
    stale_after: Duration,
    f: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    std::fs::create_dir_all(tiki_path).map_err(failed("Failed to create the .tiki directory"))?;
    let lock_path = tiki_path.join("state.json.lock");
    acquire_lock(&lock_path, max_wait, stale_after, create_lock)?;
    let _guard = StateLockGuard { path: lock_path };
    f()
}

/// Retry `create` until it makes the lock file, the wait is over, or it fails
/// for a reason waiting cannot fix.
fn acquire_lock(
    lock_path: &Path,
    max_wait: Duration,
    stale_after: Duration,
    mut create: impl FnMut(&Path) -> std::io::Result<()>,
) -> Result<(), String> {
    use std::io::ErrorKind::{AlreadyExists, PermissionDenied};
    let start = std::time::Instant::now();
    loop {
        let error = match create(lock_path) {
            Ok(()) => return Ok(()),
            Err(e) => e,
        };
        // Windows reports a lock file that is mid-delete as PermissionDenied.
        if !matches!(error.kind(), AlreadyExists | PermissionDenied) {
            return Err(format!("failed to acquire state lock {:?}: {}", lock_path, error));
        }
        // No age: the lock vanished since, so the next try should get it.
        let modified = std::fs::metadata(lock_path).and_then(|m| m.modified()).ok();
        let age = modified.and_then(|t| SystemTime::now().duration_since(t).ok());
        if age.is_some_and(|a| a > stale_after) {
            // Holder died and left the lock behind: take it over.
            let _ = std::fs::remove_file(lock_path);
        } else if start.elapsed() > max_wait {
            let waited = max_wait.as_millis();
            return Err(format!("timed out after {}ms waiting for state lock {:?}: {}", waited, lock_path, error));
        } else {
            std::thread::sleep(LOCK_RETRY);
        }
    }
}

const DEFAULT_BACKUP_RETENTION: usize = 10;

/// Back up state.json to `.tiki/backups/state.{timestamp}.json`.
/// Creates the backups directory if needed. Returns the backup file path.
pub fn backup_state(tiki_path: &Path) -> Result<PathBuf, String> {
    let state_file = tiki_path.join("state.json");
    if !state_file.exists() {
        return Err("state.json does not exist, nothing to back up".to_string());
    }

    let backups_dir = tiki_path.join("backups");
    std::fs::create_dir_all(&backups_dir).map_err(failed("Failed to create backups directory"))?;

    // Timestamp with colons replaced by hyphens for filesystem safety
    let now = chrono::Utc::now().format("%Y-%m-%dT%H-%M-%S").to_string();
    let backup_name = format!("state.{}.json", now);
    let backup_path = backups_dir.join(&backup_name);

    std::fs::copy(&state_file, &backup_path).map_err(failed("Failed to copy state to backup"))?;

    log::info!("Backed up state.json to {:?}", backup_path);

    // Enforce retention limit
    let retention = read_backup_retention(tiki_path);
    cleanup_old_backups(&backups_dir, retention);

    Ok(backup_path)
}

/// Read backup retention count from `.tiki/config.json`, defaulting to 10.
fn read_backup_retention(tiki_path: &Path) -> usize {
    let config_path = tiki_path.join("config.json");
    std::fs::read_to_string(&config_path)
        .ok()
        .and_then(|content| serde_json::from_str::<serde_json::Value>(&content).ok())
        .and_then(|config| config["backupRetention"].as_u64())
        .map_or(DEFAULT_BACKUP_RETENTION, |n| n as usize)
}

/// Remove old backups beyond the retention limit. Keeps the newest N files.
///
/// Only prunes timestamped numbered backups (`state.YYYY-MM-DDTHH-MM-SS.json`).
/// `.broken.json` safety copies created by `restore_from_backup_safe` are
/// deliberately excluded so the user can inspect them after corruption.
fn cleanup_old_backups(backups_dir: &Path, retention: usize) {
    let mut backups: Vec<PathBuf> = std::fs::read_dir(backups_dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| is_numbered_backup(&entry.file_name().to_string_lossy()))
        .map(|entry| entry.path())
        .collect();

    // Sort by filename descending (newest first, since timestamps sort lexicographically)
    backups.sort_by(|a, b| b.file_name().cmp(&a.file_name()));

    // Remove everything beyond the retention limit
    for old in backups.iter().skip(retention) {
        log::info!("Pruning old backup: {:?}", old);
        let _ = std::fs::remove_file(old);
    }
}

/// Returns true for filenames matching `state.<timestamp>.json` (the rotation
/// pool), where `<timestamp>` is the chrono `%Y-%m-%dT%H-%M-%S` format used by
/// `backup_state`. Excludes `state.<timestamp>.broken.json`, `state.broken.json`,
/// and any other suffixed variant. Used by `cleanup_old_backups` so safety
/// copies survive retention.
fn is_numbered_backup(name: &str) -> bool {
    // The middle must look like a timestamp: contain a 'T' separator and no dots
    // (a dot would indicate a sub-suffix like `.broken`).
    backup_timestamp(name).is_some_and(|m| !m.contains('.') && m.contains('T') && m.contains('-'))
}

/// The part between `state.` and `.json`.
fn backup_timestamp(name: &str) -> Option<&str> {
    name.strip_prefix("state.")?.strip_suffix(".json")
}

/// List available backup files, newest first.
pub fn list_backup_files(tiki_path: &Path) -> Result<Vec<BackupInfo>, String> {
    let backups_dir = tiki_path.join("backups");
    if !backups_dir.exists() {
        return Ok(Vec::new());
    }

    let mut backups: Vec<BackupInfo> = std::fs::read_dir(&backups_dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter_map(|entry| {
            let filename = entry.file_name().to_string_lossy().to_string();
            let timestamp = backup_timestamp(&filename)?.to_string();
            let size_bytes = entry.metadata().ok()?.len();
            Some(BackupInfo { filename, timestamp, size_bytes })
        })
        .collect();

    // Newest first
    backups.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
    Ok(backups)
}

/// Restore state.json from a backup file. Creates a safety backup of current
/// state first, then atomically writes the backup content as the new state.
pub fn restore_from_backup(tiki_path: &Path, backup_filename: &str) -> Result<(), String> {
    write_state_from_backup(tiki_path, backup_filename, |tiki| {
        let _ = backup_state(tiki);
    })
}

/// Check the backup, keep a copy of the current state, then write the backup's
/// content as state.json.
fn write_state_from_backup(
    tiki_path: &Path,
    backup_filename: &str,
    keep_current: impl FnOnce(&Path),
) -> Result<(), String> {
    // Keeping the current state can prune old backups, so read the backup first.
    let content = read_backup_content(tiki_path, backup_filename)?;
    serde_json::from_str::<serde_json::Value>(&content).map_err(failed("Backup contains invalid JSON"))?;
    keep_current(tiki_path);
    atomic_write(&tiki_path.join("state.json"), &content)?;
    log::info!("Restored state.json from backup: {}", backup_filename);
    Ok(())
}

/// Copy the current state aside before it is replaced: as `.broken.json`, which
/// is never pruned, when it does not parse; else as a normal numbered backup.
fn keep_current_state(tiki_path: &Path) {
    let current = std::fs::read_to_string(tiki_path.join("state.json")).unwrap_or_default();
    let _ = match serde_json::from_str::<serde_json::Value>(&current) {
        Ok(_) => backup_state(tiki_path).map(Some),
        Err(_) => snapshot_broken_state(tiki_path),
    };
}

/// Copy the current `state.json` to `backups/state.{ts}.broken.json` so the
/// user can inspect or recover the corrupt state later. The `.broken` suffix
/// excludes this file from `cleanup_old_backups` retention. Returns the
/// created path, or Ok(None) if state.json doesn't exist.
pub fn snapshot_broken_state(tiki_path: &Path) -> Result<Option<PathBuf>, String> {
    let state_file = tiki_path.join("state.json");
    if !state_file.exists() {
        return Ok(None);
    }

    let backups_dir = tiki_path.join("backups");
    std::fs::create_dir_all(&backups_dir).map_err(failed("Failed to create backups directory"))?;

    let now = chrono::Utc::now().format("%Y-%m-%dT%H-%M-%S").to_string();
    let broken_name = format!("state.{}.broken.json", now);
    let broken_path = backups_dir.join(&broken_name);

    std::fs::copy(&state_file, &broken_path).map_err(failed("Failed to copy state to .broken backup"))?;

    log::info!("Snapshotted broken state to {:?}", broken_path);
    Ok(Some(broken_path))
}

/// Restore state.json from a backup, with a pre-flight safety copy that
/// names the current file `state.{ts}.broken.json` when it is unparseable.
/// If the current state IS parseable, falls back to a normal numbered backup
/// (matching the behavior of `restore_from_backup`). The `.broken.json`
/// safety copy is preserved across retention pruning.
pub fn restore_from_backup_safe(tiki_path: &Path, backup_filename: &str) -> Result<(), String> {
    write_state_from_backup(tiki_path, backup_filename, keep_current_state)
}

/// Write a fresh, empty canonical state.json (`{"schemaVersion": 1,
/// "activeWork": {}}`). If the current file exists, snapshot it as
/// `.broken.json` first when unparseable, or as a normal numbered backup
/// otherwise. Always atomic-writes the new content.
pub fn write_fresh_state(tiki_path: &Path) -> Result<(), String> {
    std::fs::create_dir_all(tiki_path).map_err(failed("Failed to create tiki directory"))?;
    keep_current_state(tiki_path);
    let state_file = tiki_path.join("state.json");
    atomic_write(&state_file, CANONICAL_FRESH_STATE)?;
    log::info!("Wrote fresh state.json at {:?}", state_file);
    Ok(())
}

/// Canonical empty state.json literal — `{"schemaVersion": 1, "activeWork":
/// {}}`. The state schema root is `additionalProperties: false`, so this seed
/// must contain EXACTLY these two keys (no `history`, no timestamps) or schema
/// validation breaks. Identical to the literal `write_fresh_state` writes.
const CANONICAL_FRESH_STATE: &str = "{\n  \"schemaVersion\": 1,\n  \"activeWork\": {}\n}\n";

/// Starter `.gitignore` content for a freshly-initialized Tiki project.
///
/// Policy: ignore the machine-local runtime files under `.tiki/` (state.json
/// and its lock, the intent journal, insights, backups, broken-state
/// snapshots; #307: a tracked state.json is rolled back by checkouts) plus the
/// usual build artifacts. `plans/`, `releases/` and `research/` are
/// committed: they are the durable, reviewable record of the work. Mirrors
/// TIKI_GITIGNORE_LINES in packages/framework/scripts/init-project.mjs
/// (parity test: init-project.test.mjs).
const STARTER_GITIGNORE: &str = "# Tiki: machine-local runtime state (never committed, #307)\n\
.tiki/state.json\n\
.tiki/state.json.lock\n\
.tiki/journal.ndjson\n\
.tiki/insights/\n\
.tiki/backups/\n\
.tiki/*.broken.json\n\
*.backup\n\
\n\
# Note: .tiki/plans/, .tiki/releases/ and .tiki/research/ are committed\n\
# (the durable record of the work): do not ignore them.\n\
\n\
# Build artifacts\n\
node_modules/\n\
target/\n\
dist/\n";

/// Seed a fresh, canonical `state.json` ONLY if one is absent — the
/// idempotency guarantee for project init.
///
/// If `tiki_path/state.json` already exists, returns `Ok(false)` WITHOUT
/// reading, backing up, or overwriting it (deliberately never goes through the
/// destructive `write_fresh_state` path). Otherwise creates the directory tree
/// and atomic-writes the canonical empty-state literal, returning `Ok(true)`.
pub fn seed_state_if_absent(tiki_path: &Path) -> Result<bool, String> {
    let state_file = tiki_path.join("state.json");
    if state_file.exists() {
        return Ok(false);
    }

    std::fs::create_dir_all(tiki_path).map_err(failed("Failed to create tiki directory"))?;
    atomic_write(&state_file, CANONICAL_FRESH_STATE)?;

    log::info!("Seeded canonical state.json at {:?}", state_file);
    Ok(true)
}

/// Write a starter `.gitignore` at the project root ONLY if one is absent.
///
/// If `project_root/.gitignore` already exists, returns `Ok(false)` and leaves
/// the user's file untouched (never clobbers). Otherwise writes the starter
/// content and returns `Ok(true)`.
pub fn write_starter_gitignore(project_root: &Path) -> Result<bool, String> {
    let gitignore = project_root.join(".gitignore");
    if gitignore.exists() {
        return Ok(false);
    }

    std::fs::write(&gitignore, STARTER_GITIGNORE).map_err(failed("Failed to write .gitignore"))?;

    log::info!("Wrote starter .gitignore at {:?}", gitignore);
    Ok(true)
}

/// Read raw text content of a backup file. Used by the frontend recovery
/// dialog to (a) preview content and (b) validate parseability before
/// offering Restore.
pub fn read_backup_content(tiki_path: &Path, backup_filename: &str) -> Result<String, String> {
    // Basic guard: disallow path traversal — only accept simple filenames.
    if backup_filename.contains('/') || backup_filename.contains('\\') {
        return Err("Invalid backup filename".to_string());
    }
    let backup_path = tiki_path.join("backups").join(backup_filename);
    if !backup_path.exists() {
        return Err(format!("Backup file not found: {}", backup_filename));
    }
    std::fs::read_to_string(&backup_path).map_err(|e| format!("Failed to read backup: {}", e))
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub filename: String,
    pub timestamp: String,
    pub size_bytes: u64,
}

/// Remove any stale `.tmp` files in the `.tiki/` directory tree.
/// These can be left behind if the app crashes mid-write.
pub fn cleanup_stale_tmp_files(tiki_path: &Path) {
    for entry in std::fs::read_dir(tiki_path).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            // Recurse into subdirectories (plans/, releases/, backups/)
            cleanup_stale_tmp_files(&path);
        } else if path.extension().is_some_and(|e| e == "tmp") {
            log::info!("Removing stale temp file: {:?}", path);
            let _ = std::fs::remove_file(&path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// Build a fresh, unique temp `.tiki/` directory per test. Uses the OS
    /// temp dir + nanosecond suffix to avoid collisions across parallel
    /// test runs. Caller is responsible for cleanup (we leave the dir; the
    /// OS will recycle temp space). Returns the tiki_path.
    fn make_tiki_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("tiki-recov-{}-{}", label, nanos));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_state(tiki: &Path, content: &str) {
        std::fs::write(tiki.join("state.json"), content).unwrap();
    }

    fn write_backup(tiki: &Path, filename: &str, content: &str) {
        let backups_dir = tiki.join("backups");
        std::fs::create_dir_all(&backups_dir).unwrap();
        std::fs::write(backups_dir.join(filename), content).unwrap();
    }

    #[test]
    fn is_numbered_backup_accepts_timestamped_names() {
        assert!(is_numbered_backup("state.2026-05-11T16-30-00.json"));
        assert!(is_numbered_backup("state.2026-01-01T00-00-00.json"));
    }

    #[test]
    fn is_numbered_backup_rejects_broken_variants_and_others() {
        assert!(!is_numbered_backup("state.2026-05-11T16-30-00.broken.json"));
        assert!(!is_numbered_backup("state.broken.json"));
        assert!(!is_numbered_backup("other.json"));
        assert!(!is_numbered_backup("state.2026-05-11T16-30-00.txt"));
    }

    #[test]
    fn restore_from_backup_safe_succeeds_with_parseable_state() {
        let tiki = make_tiki_dir("safe-ok");
        let valid_old = r#"{"schemaVersion":1,"activeWork":{}}"#;
        let valid_new = r#"{"schemaVersion":1,"activeWork":{"issue:1":{"type":"issue","issue":{"number":1,"title":"x"},"status":"completed","createdAt":"2026-01-01T00:00:00.000Z","lastActivity":"2026-01-01T00:00:00.000Z"}}}"#;
        write_state(&tiki, valid_old);
        write_backup(&tiki, "state.2026-05-11T16-30-00.json", valid_new);

        let result = restore_from_backup_safe(&tiki, "state.2026-05-11T16-30-00.json");
        assert!(result.is_ok(), "restore failed: {:?}", result);

        let after = std::fs::read_to_string(tiki.join("state.json")).unwrap();
        assert!(
            after.contains("\"issue:1\""),
            "state.json should contain restored content; got: {}",
            after
        );
    }

    #[test]
    fn restore_from_backup_safe_leaves_broken_snapshot_for_unparseable_state() {
        let tiki = make_tiki_dir("safe-broken");
        let broken_content = "{ this is { not valid json";
        let valid_new = r#"{"schemaVersion":1,"activeWork":{}}"#;
        write_state(&tiki, broken_content);
        write_backup(&tiki, "state.2026-05-11T16-30-00.json", valid_new);

        let result = restore_from_backup_safe(&tiki, "state.2026-05-11T16-30-00.json");
        assert!(result.is_ok(), "restore failed: {:?}", result);

        // Verify a .broken.json snapshot exists in backups/
        let backups_dir = tiki.join("backups");
        let mut found_broken = false;
        for entry in std::fs::read_dir(&backups_dir).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with(".broken.json") {
                let snapshot = std::fs::read_to_string(entry.path()).unwrap();
                assert_eq!(
                    snapshot, broken_content,
                    ".broken.json snapshot should preserve original corrupt content"
                );
                found_broken = true;
            }
        }
        assert!(found_broken, ".broken.json safety copy was not created");

        // Verify state.json now holds the new content
        let after = std::fs::read_to_string(tiki.join("state.json")).unwrap();
        assert_eq!(after, valid_new);
    }

    #[test]
    fn unique_tmp_paths_differ_per_call_and_end_in_tmp() {
        let target = PathBuf::from("/x/.tiki/state.json");
        let a = unique_tmp_path(&target);
        let b = unique_tmp_path(&target);
        assert_ne!(a, b, "two writers must not share a temp name");
        for p in [&a, &b] {
            let name = p.file_name().unwrap().to_string_lossy().to_string();
            assert!(name.starts_with("state.json."), "{}", name);
            assert!(name.ends_with(".tmp"), "watcher/cleanup rely on the .tmp suffix: {}", name);
            assert_ne!(name, "state.json.tmp");
            assert_eq!(p.parent(), target.parent());
        }
    }

    #[test]
    fn atomic_write_leaves_no_temp_files_behind() {
        let tiki = make_tiki_dir("atomic-unique");
        let file = tiki.join("state.json");
        atomic_write(&file, "{\"a\":1}").unwrap();
        atomic_write(&file, "{\"a\":2}").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{\"a\":2}");
        let leftovers: Vec<_> = std::fs::read_dir(&tiki)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp files left: {:?}", leftovers);
    }

    #[test]
    fn state_lock_is_released_after_the_closure() {
        let tiki = make_tiki_dir("lock-release");
        let out = with_state_lock(&tiki, || {
            assert!(tiki.join("state.json.lock").exists(), "lock must be held inside");
            Ok(7)
        })
        .unwrap();
        assert_eq!(out, 7);
        assert!(!tiki.join("state.json.lock").exists(), "lock must be gone afterwards");
        // An error inside still releases the lock.
        let err = with_state_lock(&tiki, || -> Result<(), String> { Err("boom".into()) });
        assert!(err.is_err());
        assert!(!tiki.join("state.json.lock").exists());
    }

    #[test]
    fn state_lock_waits_then_times_out_while_held() {
        let tiki = make_tiki_dir("lock-held");
        std::fs::write(tiki.join("state.json.lock"), "999999").unwrap();
        let mut ran = false;
        let res = with_state_lock_opts(
            &tiki,
            Duration::from_millis(100),
            Duration::from_secs(60),
            || {
                ran = true;
                Ok(())
            },
        );
        assert!(res.unwrap_err().contains("timed out"));
        assert!(!ran, "must not run the write without the lock");
        assert!(tiki.join("state.json.lock").exists(), "someone else's lock is left alone");
    }

    #[test]
    fn state_lock_takes_over_a_stale_lock() {
        let tiki = make_tiki_dir("lock-stale");
        std::fs::write(tiki.join("state.json.lock"), "999999").unwrap();
        std::thread::sleep(Duration::from_millis(30));
        let res = with_state_lock_opts(
            &tiki,
            Duration::from_millis(500),
            Duration::from_millis(10),
            || Ok("ran"),
        );
        assert_eq!(res.unwrap(), "ran");
        assert!(!tiki.join("state.json.lock").exists());
    }

    #[test]
    fn restore_from_backup_safe_leaves_no_tmp_file_after_success() {
        // Atomic write check: state.json.tmp must NOT exist after a clean
        // restore — atomic_write renames it onto state.json.
        let tiki = make_tiki_dir("safe-atomic");
        let valid_old = r#"{"schemaVersion":1,"activeWork":{}}"#;
        let valid_new = r#"{"schemaVersion":1,"activeWork":{"a":{"type":"issue","issue":{"number":2,"title":"y"},"status":"completed","createdAt":"2026-01-01T00:00:00.000Z","lastActivity":"2026-01-01T00:00:00.000Z"}}}"#;
        write_state(&tiki, valid_old);
        write_backup(&tiki, "state.2026-05-11T16-30-00.json", valid_new);

        restore_from_backup_safe(&tiki, "state.2026-05-11T16-30-00.json").unwrap();

        let tmp_path = tiki.join("state.json.tmp");
        assert!(
            !tmp_path.exists(),
            "state.json.tmp must not exist after successful atomic write"
        );
    }

    #[test]
    fn cleanup_old_backups_preserves_broken_snapshots() {
        let tiki = make_tiki_dir("cleanup-broken");
        let backups_dir = tiki.join("backups");
        std::fs::create_dir_all(&backups_dir).unwrap();

        // Create 12 timestamped backups (well over the default retention of 10)
        for i in 0..12 {
            let ts = format!("2026-05-11T16-{:02}-00", i);
            std::fs::write(
                backups_dir.join(format!("state.{}.json", ts)),
                r#"{"schemaVersion":1,"activeWork":{}}"#,
            )
            .unwrap();
        }
        // Plus a single .broken.json snapshot
        std::fs::write(
            backups_dir.join("state.2026-05-11T16-00-00.broken.json"),
            "garbage",
        )
        .unwrap();

        cleanup_old_backups(&backups_dir, 10);

        // The .broken.json file must still exist
        assert!(
            backups_dir
                .join("state.2026-05-11T16-00-00.broken.json")
                .exists(),
            ".broken.json snapshots should NOT be pruned by cleanup_old_backups"
        );

        // And we should be down to 10 timestamped backups
        let remaining_numbered: Vec<_> = std::fs::read_dir(&backups_dir)
            .unwrap()
            .flatten()
            .filter(|e| {
                let n = e.file_name().to_string_lossy().to_string();
                is_numbered_backup(&n)
            })
            .collect();
        assert_eq!(
            remaining_numbered.len(),
            10,
            "Expected 10 numbered backups remaining after retention prune"
        );
    }

    #[test]
    fn write_fresh_state_creates_canonical_empty_state() {
        let tiki = make_tiki_dir("fresh");
        let valid_old = r#"{"schemaVersion":1,"activeWork":{"x":{"type":"issue","issue":{"number":3,"title":"z"},"status":"executing","createdAt":"2026-01-01T00:00:00.000Z","lastActivity":"2026-01-01T00:00:00.000Z"}}}"#;
        write_state(&tiki, valid_old);

        write_fresh_state(&tiki).unwrap();

        let after = std::fs::read_to_string(tiki.join("state.json")).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(parsed["schemaVersion"], 1);
        assert!(parsed["activeWork"].is_object());
        assert_eq!(parsed["activeWork"].as_object().unwrap().len(), 0);
    }

    #[test]
    fn write_fresh_state_snapshots_broken_state_first() {
        let tiki = make_tiki_dir("fresh-broken");
        let broken = "not valid json {{{";
        write_state(&tiki, broken);

        write_fresh_state(&tiki).unwrap();

        let backups_dir = tiki.join("backups");
        let mut found_broken = false;
        for entry in std::fs::read_dir(&backups_dir).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with(".broken.json") {
                let snap = std::fs::read_to_string(entry.path()).unwrap();
                assert_eq!(snap, broken);
                found_broken = true;
            }
        }
        assert!(
            found_broken,
            "write_fresh_state should snapshot broken state to .broken.json first"
        );
    }

    #[test]
    fn read_backup_content_rejects_path_traversal() {
        let tiki = make_tiki_dir("traversal");
        assert!(read_backup_content(&tiki, "../../../etc/passwd").is_err());
        assert!(read_backup_content(&tiki, "subdir/file.json").is_err());
        assert!(read_backup_content(&tiki, "subdir\\file.json").is_err());
    }

    #[test]
    fn read_backup_content_returns_text() {
        let tiki = make_tiki_dir("read");
        write_backup(&tiki, "state.2026-05-11T16-30-00.json", "hello world");
        let got = read_backup_content(&tiki, "state.2026-05-11T16-30-00.json").unwrap();
        assert_eq!(got, "hello world");
    }

    #[test]
    fn seed_state_if_absent_writes_canonical_when_missing() {
        let tiki = make_tiki_dir("seed-missing");
        // Remove the dir entirely so seed must create it from scratch.
        std::fs::remove_dir_all(&tiki).unwrap();

        let wrote = seed_state_if_absent(&tiki).unwrap();
        assert!(wrote, "seed should return Ok(true) when state.json was absent");

        let after = std::fs::read_to_string(tiki.join("state.json")).unwrap();
        // Exact canonical bytes.
        assert_eq!(after, "{\n  \"schemaVersion\": 1,\n  \"activeWork\": {}\n}\n");

        // Parsed: exactly the two keys, no extras (schema is
        // additionalProperties:false at the root).
        let parsed: serde_json::Value = serde_json::from_str(&after).unwrap();
        let obj = parsed.as_object().unwrap();
        assert_eq!(obj.len(), 2, "seed must have exactly schemaVersion + activeWork");
        assert_eq!(parsed["schemaVersion"], 1);
        assert_eq!(parsed["activeWork"].as_object().unwrap().len(), 0);
    }

    #[test]
    fn seed_state_if_absent_preserves_existing() {
        let tiki = make_tiki_dir("seed-existing");
        let existing = r#"{"schemaVersion":1,"activeWork":{"issue:42":{}}}"#;
        write_state(&tiki, existing);

        let wrote = seed_state_if_absent(&tiki).unwrap();
        assert!(!wrote, "seed should return Ok(false) when state.json exists");

        // File must be byte-identical — seed did not touch it.
        let after = std::fs::read_to_string(tiki.join("state.json")).unwrap();
        assert_eq!(
            after, existing,
            "existing state.json must be preserved byte-for-byte"
        );

        // Crucially: NO backup was created. The destructive write_fresh_state
        // path backs up before overwriting; seed must never take that path.
        let backups_dir = tiki.join("backups");
        let backup_count = if backups_dir.exists() {
            std::fs::read_dir(&backups_dir).unwrap().flatten().count()
        } else {
            0
        };
        assert_eq!(
            backup_count, 0,
            "seed must not create any backup (proves the destructive path was not taken)"
        );
    }

    #[test]
    fn write_starter_gitignore_skips_existing() {
        let root = make_tiki_dir("gitignore-existing");
        let sentinel = "# user's own gitignore\nmy-secret-file\n";
        std::fs::write(root.join(".gitignore"), sentinel).unwrap();

        let wrote = write_starter_gitignore(&root).unwrap();
        assert!(!wrote, "should return Ok(false) when .gitignore already exists");

        let after = std::fs::read_to_string(root.join(".gitignore")).unwrap();
        assert_eq!(after, sentinel, "existing .gitignore must be left untouched");
    }

    #[test]
    fn write_starter_gitignore_writes_when_absent() {
        let root = make_tiki_dir("gitignore-absent");

        let wrote = write_starter_gitignore(&root).unwrap();
        assert!(wrote, "should return Ok(true) when .gitignore is absent");

        let content = std::fs::read_to_string(root.join(".gitignore")).unwrap();
        assert!(
            content.contains("journal.ndjson"),
            "starter .gitignore should ignore the intent journal"
        );
        // #307: state.json is machine-local runtime state and must be
        // ignored; plans/ (the committed record) must not be.
        let rules: Vec<&str> = content
            .lines()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty() && !l.starts_with('#'))
            .collect();
        assert!(
            rules.contains(&".tiki/state.json"),
            "starter .gitignore must ignore .tiki/state.json (#307)"
        );
        assert!(
            !rules.iter().any(|l| l.contains("plans")),
            "starter .gitignore must not ignore .tiki/plans/ (committed)"
        );
    }

    use crate::test_support::TempDir;

    #[test]
    fn a_file_that_never_parses_or_reads_is_an_error_after_three_tries() {
        let dir = TempDir::new("fs");
        let bad = dir.write("bad.json", "{");
        let err = read_json_resilient::<serde_json::Value>(&bad).unwrap_err();
        assert!(err.starts_with("parse error (attempt 3)"), "{err}");
        let err = read_json_resilient::<serde_json::Value>(&dir.mkdir("dir.json")).unwrap_err();
        assert!(err.starts_with("read error (attempt 3)"), "{err}");
    }

    #[test]
    fn a_write_that_fails_says_where_and_leaves_no_temp_file() {
        let dir = TempDir::new("fs");
        let err = atomic_write(&dir.join("missing/state.json"), "{}").unwrap_err();
        assert!(err.starts_with("Failed to write temp file"), "{err}");
        // A folder is in the way of the target.
        let err = atomic_write(&dir.mkdir("state.json"), "{}").unwrap_err();
        assert!(err.starts_with("Failed to rename"), "{err}");
        assert_eq!(std::fs::read_dir(&*dir).unwrap().count(), 1);
    }

    #[test]
    fn a_rename_is_retried_only_while_a_reader_is_in_the_way() {
        let attempts = |failures: usize, kind: std::io::ErrorKind| {
            let mut tries = 0;
            let result = rename_with_retry(|| {
                tries += 1;
                if tries <= failures { Err(kind.into()) } else { Ok(()) }
            });
            (tries, result.is_ok())
        };
        use std::io::ErrorKind::{NotFound, PermissionDenied};
        assert_eq!(attempts(2, PermissionDenied), (3, true));
        assert_eq!(attempts(99, PermissionDenied), (RENAME_BACKOFF_MS.len() + 1, false));
        assert_eq!(attempts(1, NotFound), (1, false));
    }

    #[test]
    fn a_file_where_the_backups_belong_is_an_error() {
        let dir = TempDir::new("fs");
        dir.write("backups", "a file");
        assert!(list_backup_files(&dir).is_err());
    }

    #[test]
    fn a_lock_that_cannot_be_created_fails_at_once() {
        let dir = TempDir::new("fs");
        let broken = |_: &Path| Err(std::io::Error::other("disk on fire"));
        let wait = Duration::from_secs(60);
        let err = acquire_lock(&dir.join("lock"), wait, wait, broken).unwrap_err();
        assert!(err.contains("failed to acquire") && err.contains("disk on fire"), "{err}");
    }

    #[test]
    fn a_lock_freed_while_waiting_is_taken() {
        let dir = TempDir::new("fs");
        let mut tries = 0;
        let freed_on_third = |_: &Path| {
            tries += 1;
            if tries < 3 { Err(std::io::ErrorKind::PermissionDenied.into()) } else { Ok(()) }
        };
        let wait = Duration::from_secs(60);
        acquire_lock(&dir.join("lock"), wait, wait, freed_on_third).unwrap();
        assert_eq!(tries, 3);
    }

    #[test]
    fn backups_follow_the_configured_retention_and_list_newest_first() {
        let dir = TempDir::new("fs");
        assert!(backup_state(&dir).unwrap_err().contains("nothing to back up"));
        assert!(list_backup_files(&dir).unwrap().is_empty());
        dir.write("state.json", "{}");
        dir.write("config.json", r#"{"backupRetention":2}"#);
        for day in ["01", "02", "03"] {
            dir.write(&format!("backups/state.2020-01-{day}T00-00-00.json"), "{}");
        }
        dir.write("backups/notes.txt", "not a backup");
        let newest = backup_state(&dir).unwrap();
        let names: Vec<_> = list_backup_files(&dir).unwrap().into_iter().map(|b| (b.filename, b.size_bytes)).collect();
        let newest = newest.file_name().unwrap().to_string_lossy().to_string();
        assert_eq!(names, [(newest, 2), ("state.2020-01-03T00-00-00.json".to_string(), 2)]);
    }

    #[test]
    fn restoring_keeps_a_copy_of_the_current_state() {
        let dir = TempDir::new("fs");
        dir.write("state.json", r#"{"now":1}"#);
        dir.write("backups/state.2020-01-01T00-00-00.json", r#"{"old":1}"#);
        dir.write("backups/state.2019-01-01T00-00-00.json", "garbage");
        restore_from_backup(&dir, "state.2020-01-01T00-00-00.json").unwrap();
        assert_eq!(dir.read("state.json"), r#"{"old":1}"#);
        let newest = &list_backup_files(&dir).unwrap()[0].filename;
        assert_eq!(read_backup_content(&dir, newest).unwrap(), r#"{"now":1}"#);

        let err = restore_from_backup(&dir, "state.2019-01-01T00-00-00.json").unwrap_err();
        assert!(err.starts_with("Backup contains invalid JSON"), "{err}");
        let err = restore_from_backup(&dir, "gone.json").unwrap_err();
        assert!(err.starts_with("Backup file not found"), "{err}");
        assert_eq!(dir.read("state.json"), r#"{"old":1}"#, "a refused restore changes nothing");
    }

    #[test]
    fn a_fresh_state_without_an_old_one_makes_no_backup() {
        let dir = TempDir::new("fs");
        write_fresh_state(&dir.join(".tiki")).unwrap();
        assert!(dir.join(".tiki/state.json").exists() && !dir.join(".tiki/backups").exists());
    }

    #[test]
    fn stale_temp_files_are_swept_in_subfolders_and_nothing_else() {
        let dir = TempDir::new("fs");
        let (a, b) = (dir.write("state.json.1.tmp", ""), dir.write("plans/issue-1.json.2.tmp", ""));
        let kept = dir.write("plans/issue-1.json", "{}");
        cleanup_stale_tmp_files(&dir);
        assert!(!a.exists() && !b.exists() && kept.exists());
        cleanup_stale_tmp_files(&dir.join("missing"));
    }
}
