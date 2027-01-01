//! Commands against real files in a temp folder, damaged ones included: a file
//! that cannot be read is played by a folder with its name.

use super::*;
use crate::github::fake_cli::{Answer, Fake};
use crate::test_support::TempDir;
use serde_json::json;
use std::sync::mpsc::channel;
use std::time::Duration;

fn release(json: serde_json::Value) -> TikiRelease {
    serde_json::from_value(json).unwrap()
}

fn def(version: &str, status: &str) -> String {
    json!({ "version": version, "status": status, "issues": [], "createdAt": "2026-01-01T00:00:00Z" }).to_string()
}

#[test]
fn a_work_entry_is_paused_and_removed_with_a_tombstone() {
    let dir = TempDir::new("work");
    let call = |action| update_work_status("issue:1".into(), action, dir.arg());
    assert_eq!(call(WorkAction::Pause).unwrap_err(), "state.json not found");
    let entry = json!({ "type": "issue", "issue": { "number": 1 }, "status": "executing", "createdAt": "x" });
    dir.write("state.json", &json!({ "activeWork": { "issue:1": entry } }).to_string());
    let other = update_work_status("issue:2".into(), WorkAction::Pause, dir.arg());
    assert_eq!(other.unwrap_err(), "work item issue:2 not found");
    call(WorkAction::Pause).unwrap();
    assert!(dir.read("state.json").contains("\"paused\""));
    call(WorkAction::Remove).unwrap();
    let state: serde_json::Value = serde_json::from_str(&dir.read("state.json")).unwrap();
    assert_eq!(state["activeWork"], json!({}));
    assert_eq!(state["history"]["removed"][0]["workId"], "issue:1");
}

#[test]
fn a_tombstone_with_an_unreadable_date_is_kept() {
    let removed = json!([{ "workId": "issue:2", "removedAt": "someday" }]);
    let mut state: TikiState = serde_json::from_value(json!({ "history": { "removed": removed } })).unwrap();
    add_removal_tombstone(&mut state, "issue:1", "2026-01-01T00:00:00Z");
    assert_eq!(state.history.unwrap().removed.unwrap().len(), 2);
}

#[test]
fn a_project_without_a_state_file_has_no_state() {
    let dir = TempDir::new("state");
    assert!(get_state(dir.arg()).unwrap().is_none());
    dir.write("state.json", "{}");
    assert!(get_state(dir.arg()).unwrap().unwrap().state.active_work.is_empty());
}

#[test]
fn plans_are_saved_and_read_back() {
    let dir = TempDir::new("plan");
    assert!(get_plan(3, dir.arg()).unwrap().is_none());
    save_plan(3, json!({ "createdAt": "x", "phases": [], "title": "T" }), dir.arg()).unwrap();
    assert_eq!(get_plan(3, dir.arg()).unwrap().unwrap().title.as_deref(), Some("T"));
}

#[test]
fn a_tiki_project_is_a_folder_with_a_tiki_folder() {
    let dir = TempDir::new("valid");
    let valid = || validate_tiki_directory(dir.arg().unwrap()).unwrap();
    assert!(!valid());
    let file = dir.write(".tiki", "a file");
    assert!(!valid());
    std::fs::remove_file(file).unwrap();
    dir.mkdir(".tiki");
    assert!(valid());
}

/// The only test that uses the process-wide watcher, so nothing replaces it.
#[test]
fn switching_projects_watches_the_new_one_and_always_stops_the_old_one() {
    let dir = TempDir::new("switch");
    dir.write(".tiki/state.json", "{}");
    let (tx, events) = channel();
    switch_project(move |e| drop(tx.send(e)), dir.arg().unwrap()).unwrap();
    // The watcher starts on its own thread, so write until it notices.
    let noticed = (0..100).any(|n| {
        dir.write(".tiki/state.json", &format!("{{\"n\":{n}}}"));
        events.recv_timeout(Duration::from_millis(300)).is_ok()
    });
    assert!(noticed);

    let missing = dir.join("missing").to_string_lossy().to_string();
    assert!(switch_project(|_| (), missing).unwrap_err().starts_with("Project folder not found"));
    // The old watcher drops its sender when it ends.
    while events.recv_timeout(Duration::from_secs(20)).is_ok() {}
    assert_eq!(events.try_recv(), Err(std::sync::mpsc::TryRecvError::Disconnected));
}

#[test]
fn damaged_release_files_do_not_hide_the_others() {
    let dir = TempDir::new("releases");
    let load = || load_tiki_releases(dir.arg(), Some(true)).unwrap();
    assert!(load().is_empty());
    dir.write("releases/v1.0.json", &def("v1.0", "active"));
    dir.write("releases/bad.json", "{");
    dir.mkdir("releases/unreadable.json");
    dir.write("releases/v0.9-changelog.md", "no definition");
    dir.write("releases/archive/v1.0.json", &def("v1.0", "shipped"));
    dir.write("releases/archive/notes.txt", "");
    let found: Vec<_> = load().into_iter().map(|r| (r.version, r.archived)).collect();
    assert_eq!(found, [("v1.0".to_string(), false), ("v1.0".to_string(), true)]);
}

#[test]
fn a_file_where_a_release_folder_belongs_is_survived() {
    let dir = TempDir::new("releases");
    dir.write("releases/v1.json", &def("v1", "active"));
    dir.write("releases/archive", "a file");
    assert_eq!(load_tiki_releases(dir.arg(), Some(true)).unwrap().len(), 1);
    assert_eq!(normalize_archived_releases(dir.arg()).unwrap(), 0);
    // Saving must not take the unreadable archive for an empty one.
    let err = save_tiki_release(release(json!({ "version": "v2", "status": "active", "issues": [], "createdAt": "x" })), None, dir.arg());
    assert!(err.unwrap_err().starts_with("could not read"));

    let other = TempDir::new("releases");
    other.write("releases", "a file");
    assert!(load_tiki_releases(other.arg(), None).unwrap().is_empty());
}

#[test]
fn a_rename_that_cannot_finish_is_undone() {
    let dir = TempDir::new("rename");
    let new = dir.write("new.json", "{}");
    assert!(remove_renamed(&dir.join("gone.json"), &new).unwrap_err().starts_with("could not remove"));
    assert!(!new.exists());
}

#[test]
fn a_changelog_that_cannot_be_read_is_an_error() {
    let dir = TempDir::new("changelog");
    dir.mkdir("releases/v1-changelog.md");
    assert!(read_release_changelog("v1".into(), dir.arg()).unwrap_err().starts_with("Failed to read changelog"));
}

#[test]
fn a_release_is_deleted_and_deleting_it_again_is_fine() {
    let dir = TempDir::new("delete");
    let file = dir.write("releases/v1.json", &def("v1", "active"));
    delete_tiki_release("v1".into(), dir.arg()).unwrap();
    assert!(!file.exists());
    delete_tiki_release("v1".into(), dir.arg()).unwrap();
}

#[test]
fn research_docs_are_listed_newest_first_with_their_front_matter() {
    let dir = TempDir::new("research");
    let list = || list_research_docs(dir.arg()).unwrap();
    assert!(list().is_empty());
    let doc = "---\n# comment\n\ntopic: \"Locks\"\ncreated: 2026-02-01\ntags: [a, 'b', ]\nissues: [4, x, 5]\nother: 1\nno colon\n---\nBody";
    dir.write("research/locks.md", doc);
    dir.write("research/old.md", "---\ntags: none\n---\n");
    dir.write("research/plain.md", "# No front matter");
    dir.write("research/open.md", "---\ntopic: never closed\n");
    dir.write("research/empty.md", "");
    dir.write("research/notes.txt", "---\n---\n");
    dir.mkdir("research/unreadable.md");
    let docs = list();
    assert_eq!(docs.iter().map(|d| d.filename.as_str()).collect::<Vec<_>>(), ["locks.md", "old.md"]);
    assert_eq!((docs[0].topic.as_str(), docs[0].created.as_str()), ("Locks", "2026-02-01"));
    assert_eq!((&docs[0].tags, &docs[0].issues), (&vec!["a".to_string(), "b".to_string()], &vec![4, 5]));
    assert_eq!((docs[1].topic.as_str(), docs[1].created.as_str(), docs[1].tags.len()), ("old", "", 0));

    let read = |name: &str| read_research_doc(name.into(), dir.arg());
    assert_eq!(read("locks.md").unwrap(), doc);
    assert_eq!(read("gone.md").unwrap_err(), "file not found");
    for name in ["../x.md", "a/b.md", "a\\b.md", "x.txt"] {
        assert_eq!(read(name).unwrap_err(), "invalid filename");
    }
}

#[test]
fn backups_are_made_listed_read_and_restored() {
    let dir = TempDir::new("backups");
    dir.write("state.json", r#"{"a":1}"#);
    let path = PathBuf::from(backup_state(dir.arg()).unwrap());
    let name = path.file_name().unwrap().to_string_lossy().to_string();
    assert_eq!(list_backups(dir.arg()).unwrap()[0].filename, name);
    assert_eq!(read_backup_content(name.clone(), dir.arg()).unwrap(), r#"{"a":1}"#);
    write_fresh_state(dir.arg()).unwrap();
    assert!(dir.read("state.json").contains("schemaVersion"));
    std::fs::write(&path, r#"{"a":2}"#).unwrap();
    restore_backup(name.clone(), dir.arg()).unwrap();
    assert!(dir.read("state.json").contains("\"a\""));
    std::fs::write(&path, r#"{"a":3}"#).unwrap();
    restore_backup_safe(name, dir.arg()).unwrap();
    assert!(dir.read("state.json").contains("\"a\""));
}

#[test]
fn init_sets_up_a_project_and_a_git_failure_is_only_a_warning() {
    let dir = TempDir::new("init");
    let fake = Fake::new([Answer::Ok(""), Answer::Ok(""), Answer::Fail("who are you?")]);
    let warnings = init_tiki_project(dir.arg().unwrap(), None, "1.2.3".into()).unwrap();
    assert!(warnings[0].starts_with("git init/commit skipped") && warnings[0].contains("who are you?"), "{warnings:?}");
    assert!(fake.lines()[0].starts_with("git init"), "{:?}", fake.lines());
    drop(fake);
    assert_eq!(read_framework_version(dir.arg().unwrap()).unwrap().as_deref(), Some("1.2.3"));
    assert!(dir.join(".tiki/state.json").exists() && dir.join(".gitignore").exists());
    assert!(dir.join(".claude/tiki/scripts/state.mjs").exists());

    // Another project, where git works: nothing to warn about.
    let clean = TempDir::new("init");
    let fake = Fake::new([Answer::Ok(""), Answer::Ok(""), Answer::Ok("")]);
    assert!(init_tiki_project(clean.arg().unwrap(), None, "1.2.3".into()).unwrap().is_empty());
    drop(fake);

    // Again, without git: nothing to warn about, and the version is updated.
    assert!(init_tiki_project(dir.arg().unwrap(), Some(false), "1.2.4".into()).unwrap().is_empty());
    assert_eq!(install_framework(dir.arg().unwrap(), "1.2.5".into()).unwrap(), "1.2.5");
    assert_eq!(dir.read(".tiki/.framework-version"), "1.2.5");
    let missing = dir.join("missing").to_string_lossy().to_string();
    assert!(install_framework(missing, "1".into()).unwrap_err().starts_with("Project path does not exist"));
}

#[test]
fn hooks_replace_settings_that_are_damaged_or_not_an_object() {
    for settings in ["{", "[]", r#"{"hooks":[],"model":"x"}"#] {
        let dir = TempDir::new("hooks");
        dir.write(".claude/settings.json", settings);
        assert!(!reconciler_hook_installed(&dir));
        ensure_reconciler_hook(&dir).unwrap();
        assert!(reconciler_hook_installed(&dir));
        assert_eq!(dir.read(".claude/settings.json").contains("model"), settings.contains("model"));
    }
}

#[test]
fn the_doctor_reports_on_a_damaged_project() {
    let dir = TempDir::new("doctor");
    let report = || tiki_doctor(Some(dir.join(".tiki").to_string_lossy().to_string())).unwrap();
    let empty = report();
    assert!(!empty.state_valid && empty.release_checks.is_empty() && empty.tracked_runtime_state.is_empty());

    dir.write(".tiki/state.json", "{");
    dir.write(".tiki/releases/v1.json", &def("v1", "not_planned"));
    dir.write(".claude/settings.json", "{");
    dir.write(".claude/commands/tiki/notes.txt", "");
    dir.write(".claude/commands/tiki/mine.md", "node .claude/tiki/scripts/mine.mjs or node .claude/tiki/README");
    dir.mkdir(".claude/commands/tiki/unreadable.md");
    let legacy = legacy_command_names().remove(0);
    dir.mkdir(&format!(".claude/commands/tiki/{legacy}.md"));
    dir.write(".tiki/insights/findings.ndjson", "{\"kind\":\"dropped-step\",\"expected\":[\"GET\",\"PLAN\"]}\n7\n{torn\n{}\n");
    let report = report();
    assert!(!report.state_valid && !report.reconciler_hook_installed && report.copy_install_detected);
    assert_eq!(report.release_checks[0].status, "not_planned");
    assert!(report.unresolved_script_paths.contains(&".claude/tiki/scripts/mine.mjs".to_string()));
    let findings = report.workflow_findings;
    assert_eq!((findings.total, findings.recent[1].step.as_deref()), (2, Some("GET|PLAN")));
    assert_eq!(findings.recent[0].kind, "unknown");
}

#[test]
fn tracked_state_is_found_with_git_and_nothing_without_it() {
    let dir = TempDir::new("tracked");
    for (answer, expected) in [
        (Answer::Ok("state.json\n"), vec![".tiki/state.json"]),
        (Answer::Fail("not a repository"), vec![]),
        (Answer::Missing, vec![]),
    ] {
        let _fake = Fake::new([answer]);
        assert_eq!(compute_tracked_runtime_state(&dir), expected);
    }
}

#[test]
fn only_recent_readable_plans_list_open_visual_criteria() {
    let dir = TempDir::new("criteria");
    let criteria = json!([
        { "id": "SC1", "description": "x", "category": "visual", "verified": false },
        { "id": "SC2", "description": "the badge is red", "category": "functional", "verified": false },
        { "id": "SC3", "description": "tests pass", "category": "functional", "verified": false },
        { "id": "SC4", "description": "badge", "verified": true },
        { "id": "SC5", "description": "tests pass", "verified": false }
    ]);
    let now = chrono::Utc::now().to_rfc3339();
    let plan = |fields: serde_json::Value| fields.to_string();
    let put = |name: &str, text: String| dir.write(&format!("plans/archive/{name}"), &text);
    put("issue-1.json", plan(json!({ "createdAt": now, "successCriteria": criteria })));
    put("issue-2.json", plan(json!({ "createdAt": now })));
    put("issue-3.json", plan(json!({ "createdAt": "long ago", "successCriteria": criteria })));
    put("issue-4.json", "{".into());
    put("notes.json", "{}".into());
    put("issue-1.txt", String::new());
    dir.mkdir("plans/archive/issue-5.json");
    let found = compute_unverified_shipped_criteria(&dir);
    assert_eq!(found.iter().map(|c| (c.issue, c.id.as_str())).collect::<Vec<_>>(), [(1, "SC1"), (1, "SC2")]);
}

#[test]
fn stale_plans_are_archived_unless_live_damaged_or_already_there() {
    let dir = TempDir::new("stale");
    for state in ["{", "{}"] {
        dir.write("state.json", state);
        assert_eq!(archive_stale_plans(dir.arg()).unwrap(), 0);
    }
    let state = json!({
        "activeWork": { "issue:4": {}, "note": {}, "release:v1": { "release": { "issues": [{ "number": 5 }, "x"] } } },
        "history": {
            "recentIssues": [1, { "number": 2 }, "x"],
            "lastCompletedIssue": { "number": 3 },
            "recentReleases": [{ "issues": [4, 5, { "number": 6 }, "x"] }, {}]
        }
    });
    dir.write("state.json", &state.to_string());
    assert_eq!(archive_stale_plans(dir.arg()).unwrap(), 0, "no plans folder");
    let plan = json!({ "phases": [{ "status": "executing" }, { "status": "skipped" }, 1] }).to_string();
    for n in [1, 3, 4, 5, 6, 7] {
        dir.write(&format!("plans/issue-{n}.json"), &plan);
    }
    dir.write("plans/issue-2.json", "garbage");
    dir.write("plans/readme.md", "");
    dir.write("plans/archive/issue-3.json", "kept");
    assert_eq!(archive_stale_plans(dir.arg()).unwrap(), 2);
    let moved: serde_json::Value = serde_json::from_str(&dir.read("plans/archive/issue-1.json")).unwrap();
    assert_eq!(moved["phases"], json!([{ "status": "completed" }, { "status": "skipped" }, 1]));
    assert_eq!(dir.read("plans/archive/issue-3.json"), "kept");
    let left: Vec<_> = [1, 2, 3, 4, 5, 6, 7].into_iter().filter(|n| dir.join(format!("plans/issue-{n}.json")).exists()).collect();
    assert_eq!(left, [2, 3, 4, 5, 7]);
}

#[test]
fn finished_release_definitions_move_to_the_archive() {
    let dir = TempDir::new("defs");
    assert_eq!(archive_stale_release_defs(dir.arg()).unwrap(), 0);
    assert_eq!(normalize_archived_releases(dir.arg()).unwrap(), 0);
    dir.write("releases/v1.json", &def("v1", "completed"));
    dir.write("releases/v2.json", &def("v2", "active"));
    dir.write("releases/v3.json", &def("v3", "not_planned"));
    dir.write("releases/v4.json", "[]");
    assert_eq!(archive_stale_release_defs(dir.arg()).unwrap(), 2);
    assert!(dir.read("releases/archive/v1.json").contains("shipped"));
    assert!(dir.read("releases/archive/v3.json").contains("not_planned"));
    dir.write("releases/archive/notes.md", "");
    dir.write("releases/archive/bad.json", "{");
    assert_eq!(normalize_archived_releases(dir.arg()).unwrap(), 1);
    assert!(dir.read("releases/archive/v3.json").contains("shipped"));
}
