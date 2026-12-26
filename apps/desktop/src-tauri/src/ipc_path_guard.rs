//! One path resolver for IPC (#313).
//!
//! Every IPC command that takes an optional `.tiki` path must turn it into a
//! path through `commands::resolve_tiki_path`, which errors when the path is
//! missing. These commands used to fall back to the process cwd, which is the
//! directory the desktop was launched from, not the active project: the
//! wrong-project class (#25, #71, #126, #133).
//!
//! Two kinds of test:
//!   - behavioral: each such command, called without a path, returns the
//!     "no project selected" error instead of reading cwd;
//!   - source scan: no `std::env::current_dir()` outside the startup
//!     allowlist, no hand-rolled `match tiki_path`, and every
//!     `#[tauri::command]` with a `tiki_path` argument calls the resolver.

use crate::commands::{self, NO_TIKI_PATH_ERR};
use std::path::{Path, PathBuf};

fn assert_no_path_error<T: std::fmt::Debug>(name: &str, r: Result<T, String>) {
    match r {
        Err(e) => assert_eq!(e, NO_TIKI_PATH_ERR, "{name}: wrong error"),
        Ok(v) => panic!("{name}: an IPC call without a project path must error, got Ok({v:?})"),
    }
}

#[test]
fn ipc_commands_without_a_project_path_return_an_error() {
    assert_no_path_error("get_state", commands::get_state(None));
    assert_no_path_error("get_plan", commands::get_plan(1, None));
    assert_no_path_error(
        "save_plan",
        commands::save_plan(1, serde_json::json!({}), None),
    );
    assert_no_path_error(
        "update_work_status",
        commands::update_work_status("issue:1".into(), commands::WorkAction::Pause, None),
    );
    assert_no_path_error("load_tiki_releases", commands::load_tiki_releases(None, Some(true)));
    let release = serde_json::from_value(serde_json::json!({
        "version": "v9.9.9",
        "status": "active",
        "issues": [],
        "createdAt": "2026-12-15T00:00:00Z"
    }))
    .expect("minimal release");
    assert_no_path_error("save_tiki_release", commands::save_tiki_release(release, None, None));
    assert_no_path_error(
        "read_release_changelog",
        commands::read_release_changelog("v1".into(), None),
    );
    assert_no_path_error("delete_tiki_release", commands::delete_tiki_release("v1".into(), None));
    assert_no_path_error("list_research_docs", commands::list_research_docs(None));
    assert_no_path_error("read_research_doc", commands::read_research_doc("a.md".into(), None));
    assert_no_path_error("backup_state", commands::backup_state(None));
    assert_no_path_error("list_backups", commands::list_backups(None));
    assert_no_path_error("restore_backup", commands::restore_backup("b.json".into(), None));
    assert_no_path_error(
        "restore_backup_safe",
        commands::restore_backup_safe("b.json".into(), None),
    );
    assert_no_path_error(
        "read_backup_content",
        commands::read_backup_content("b.json".into(), None),
    );
    assert_no_path_error("write_fresh_state", commands::write_fresh_state(None));
    assert_no_path_error("tiki_doctor", commands::tiki_doctor(None));
    assert_no_path_error(
        "normalize_archived_releases",
        commands::normalize_archived_releases(None),
    );
    assert_no_path_error(
        "archive_stale_release_defs",
        commands::archive_stale_release_defs(None),
    );
    assert_no_path_error("archive_stale_plans", commands::archive_stale_plans(None));
    assert_no_path_error("read_tiki_config", crate::config::read_tiki_config(None));
    assert_no_path_error(
        "save_tiki_config",
        crate::config::save_tiki_config(serde_json::json!({}), None),
    );
    assert_no_path_error(
        "get_tiki_fingerprint",
        crate::watcher::get_tiki_fingerprint(None),
    );
    let input = serde_json::from_value(serde_json::json!({
        "workId": "issue:1",
        "toStatus": "pending"
    }))
    .expect("minimal transition input");
    assert_no_path_error(
        "state_transition",
        crate::state_transition::state_transition(input),
    );
}

// ── Source scan ──────────────────────────────────────────────────────────────

/// Files allowed to read the process cwd, each with its reason. These run at
/// startup, before the frontend has told the backend which project is active
/// (`switch_project` re-points the watcher as soon as it does). None of them
/// answers an IPC call.
const CWD_ALLOWED: &[(&str, &str)] = &[
    ("lib.rs", "startup sweep of stale .tmp files, before any project is known"),
    ("watcher.rs", "start_watcher: startup watch until switch_project re-points it"),
];

fn src_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src")
}

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).expect("read src dir").flatten() {
        let p = entry.path();
        if p.is_dir() {
            rust_files(&p, out);
        } else if p.extension().and_then(|e| e.to_str()) == Some("rs") {
            out.push(p);
        }
    }
}

/// Source with `//` line comments removed, so prose can mention the patterns.
fn code_only(src: &str) -> String {
    src.lines()
        .map(|l| match l.find("//") {
            Some(i) => &l[..i],
            None => l,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn rel(p: &Path) -> String {
    p.strip_prefix(src_dir())
        .unwrap_or(p)
        .to_string_lossy()
        .replace('\\', "/")
}

#[test]
fn no_cwd_fallback_outside_the_startup_allowlist() {
    let mut files = Vec::new();
    rust_files(&src_dir(), &mut files);
    let needle = ["std::env::", "current_dir()"].concat();
    let mut offenders = Vec::new();
    for f in files {
        let name = rel(&f);
        if name == "ipc_path_guard.rs" {
            continue;
        }
        let code = code_only(&std::fs::read_to_string(&f).unwrap());
        let hits = code.matches(needle.as_str()).count();
        if hits == 0 {
            continue;
        }
        let allowed = CWD_ALLOWED.iter().any(|(n, _)| *n == name);
        if !allowed || hits > 1 {
            offenders.push(format!("{name} ({hits})"));
        }
    }
    assert!(
        offenders.is_empty(),
        "process-cwd reads outside the startup allowlist (route IPC paths through \
         resolve_tiki_path instead): {offenders:?}"
    );
}

#[test]
fn every_tiki_path_ipc_command_uses_the_resolver() {
    let mut files = Vec::new();
    rust_files(&src_dir(), &mut files);
    let banned = [
        ["match ", "tiki_path"].concat(),
        ["tiki_path", ".unwrap_or"].concat(),
        ["if let Some(p) = ", "tiki_path"].concat(),
    ];
    let mut offenders = Vec::new();
    for f in files {
        let name = rel(&f);
        if name == "ipc_path_guard.rs" {
            continue;
        }
        let code = code_only(&std::fs::read_to_string(&f).unwrap());
        for b in &banned {
            if code.contains(b.as_str()) {
                offenders.push(format!("{name}: `{b}`"));
            }
        }
        // Each #[tauri::command] taking `tiki_path` must call the resolver
        // before the next command starts.
        for chunk in code.split("#[tauri::command]").skip(1) {
            let sig_end = chunk.find('{').unwrap_or(chunk.len());
            if !chunk[..sig_end].contains("tiki_path: Option<String>") {
                continue;
            }
            if !chunk.contains("resolve_tiki_path(") {
                let fn_name = chunk
                    .split("fn ")
                    .nth(1)
                    .and_then(|s| s.split('(').next())
                    .unwrap_or("?");
                offenders.push(format!("{name}: {fn_name} does not call resolve_tiki_path"));
            }
        }
    }
    assert!(offenders.is_empty(), "inline .tiki path resolution: {offenders:?}");
}
