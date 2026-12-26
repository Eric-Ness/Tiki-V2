mod claude_usage;
mod commands;
mod config;
#[cfg(test)]
mod drift_harness_tests;
mod fs_utils;
mod github;
#[cfg(test)]
mod ipc_path_guard;
pub mod state;
mod state_load;
mod state_transition;
mod terminal;
mod watcher;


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

            // Clean up any stale .tmp files from previous crashes
            if let Ok(cwd) = std::env::current_dir() {
                fs_utils::cleanup_stale_tmp_files(&cwd.join(".tiki"));
            }

            // Start file watcher for .tiki directory
            let app_handle = app.handle().clone();
            std::thread::spawn(move || {
                if let Err(e) = watcher::start_watcher(app_handle) {
                    log::error!("Failed to start file watcher: {}", e);
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_state,
            watcher::get_tiki_fingerprint,
            commands::get_plan,
            commands::select_project_directory,
            commands::validate_tiki_directory,
            commands::switch_project,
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
            commands::install_framework,
            commands::init_tiki_project,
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
            terminal::commands::create_terminal,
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
