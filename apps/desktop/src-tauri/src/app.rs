//! The part that needs a running app window: the Tauri builder, and the commands
//! that take an `AppHandle`. Each of them only passes the handle's version, or a
//! function that emits an event, to code elsewhere, where the tests are. No test
//! can run this file, so coverage leaves it out: keep logic out of it.

use crate::terminal::TerminalEvent;
use crate::watcher::TikiFileEvent;
use crate::{claude_usage, commands, config, fs_utils, github, state_transition, terminal, watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_dialog::DialogExt;

fn emit(app: &AppHandle, name: &str, payload: impl Serialize + Clone) {
    if let Err(e) = app.emit(name, payload) {
        log::error!("Failed to emit {} event: {}", name, e);
    }
}

fn emit_file_event(app: &AppHandle) -> impl Fn(TikiFileEvent) + Send + 'static {
    let app = app.clone();
    move |event| emit(&app, "tiki-file-changed", event)
}

/// Open a native folder picker dialog and return the selected path
#[tauri::command]
fn select_project_directory(app: AppHandle) -> Result<Option<String>, String> {
    let dialog = app.dialog().file().set_title("Select Project Directory");
    Ok(dialog.blocking_pick_folder().map(|path| path.to_string()))
}

#[tauri::command]
fn switch_project(app: AppHandle, path: String) -> Result<(), String> {
    commands::switch_project(emit_file_event(&app), path)
}

#[tauri::command]
fn install_framework(app: AppHandle, project_path: String) -> Result<String, String> {
    commands::install_framework(project_path, app.package_info().version.to_string())
}

#[tauri::command]
fn init_tiki_project(
    app: AppHandle,
    project_path: String,
    init_git: Option<bool>,
) -> Result<Vec<String>, String> {
    commands::init_tiki_project(project_path, init_git, app.package_info().version.to_string())
}

#[tauri::command]
fn create_terminal(
    app: AppHandle,
    id: String,
    shell: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    let report = move |event| match event {
        TerminalEvent::Output(e) => emit(&app, "terminal-output", e),
        TerminalEvent::Exit(e) => emit(&app, "terminal-exit", e),
    };
    terminal::commands::open_terminal(report, id, shell, cwd)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            // Initialize logging in debug mode
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            // Initialize updater plugin
            app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;

            // Until the frontend names a project: clean up .tmp files a crash
            // left behind, and watch the folder the app was started in.
            if let Ok(cwd) = std::env::current_dir() {
                fs_utils::cleanup_stale_tmp_files(&cwd.join(".tiki"));
                watcher::switch_watch_path(emit_file_event(app.handle()), cwd);
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_state,
            watcher::get_tiki_fingerprint,
            commands::get_plan,
            select_project_directory,
            commands::validate_tiki_directory,
            switch_project,
            commands::load_tiki_releases,
            commands::save_tiki_release,
            commands::read_release_changelog,
            commands::delete_tiki_release,
            commands::backup_state,
            commands::list_backups,
            commands::restore_backup,
            commands::restore_backup_safe,
            commands::read_backup_content,
            commands::write_fresh_state,
            commands::update_work_status,
            commands::save_plan,
            commands::list_research_docs,
            commands::read_research_doc,
            install_framework,
            init_tiki_project,
            commands::read_framework_version,
            commands::check_greenfield_readiness,
            commands::tiki_doctor,
            commands::normalize_archived_releases,
            commands::archive_stale_release_defs,
            commands::archive_stale_plans,
            config::read_tiki_config,
            config::save_tiki_config,
            state_transition::state_transition,
            github::check_claude_cli,
            github::check_gh_auth,
            github::fetch_rate_limit_status,
            github::fetch_github_issues,
            github::fetch_github_releases,
            github::fetch_github_release_url,
            github::fetch_github_labels,
            github::create_github_issue,
            github::edit_github_issue,
            github::close_github_issue,
            github::reopen_github_issue,
            github::fetch_github_issue_by_number,
            github::fetch_issue_comments,
            github::post_issue_comment,
            github::enhance_issue_description,
            github::get_current_branch,
            github::list_git_branches,
            github::git_init,
            github::git_add_remote,
            github::git_commit_all,
            github::git_remote_get,
            github::fetch_github_prs,
            github::fetch_github_pr_detail,
            create_terminal,
            terminal::commands::write_terminal,
            terminal::commands::resize_terminal,
            terminal::commands::destroy_terminal,
            claude_usage::get_claude_usage,
            claude_usage::save_claude_session_key,
            claude_usage::has_claude_session_key,
            claude_usage::clear_claude_session_key,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
