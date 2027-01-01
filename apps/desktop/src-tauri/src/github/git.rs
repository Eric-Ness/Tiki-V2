use super::hidden_command;
use std::process::Output;

/// Run `git` in `project_path` (or the current directory); an error only when
/// it could not be started.
fn git(args: &[&str], project_path: Option<&str>) -> Result<Output, String> {
    let mut cmd = hidden_command("git");
    cmd.args(args);
    if let Some(path) = project_path {
        cmd.current_dir(path);
    }
    cmd.output().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "Git is not installed. Please install Git.".to_string(),
        _ => format!("Failed to run git: {}", e),
    })
}

/// stdout of a git command that succeeded, else its stderr after `failure`.
fn checked(output: Output, failure: &str) -> Result<String, String> {
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).to_string());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    if stderr.contains("not a git repository") {
        return Err("Not in a git repository.".to_string());
    }
    Err(format!("{}: {}", failure, stderr))
}

/// Get the current git branch name
/// - project_path: Optional path to the project directory. If not provided, uses current working directory.
#[tauri::command]
pub fn get_current_branch(project_path: Option<String>) -> Result<String, String> {
    let output = git(&["rev-parse", "--abbrev-ref", "HEAD"], project_path.as_deref())?;
    Ok(checked(output, "Failed to get current branch")?.trim().to_string())
}

/// List all git branches (local)
/// - project_path: Optional path to the project directory. If not provided, uses current working directory.
#[tauri::command]
pub fn list_git_branches(project_path: Option<String>) -> Result<Vec<String>, String> {
    let output = git(&["branch", "--format=%(refname:short)"], project_path.as_deref())?;
    let names = checked(output, "Failed to list branches")?;
    Ok(names.lines().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect())
}

/// Initialize a new git repository at `project_path` with `main` as the default
/// branch (`git init -b main`). If the running git is too old to accept `-b`,
/// falls back to repointing HEAD at `refs/heads/main` via `git symbolic-ref`.
#[tauri::command]
pub fn git_init(project_path: String) -> Result<(), String> {
    let path = Some(project_path.as_str());
    if git(&["init", "-b", "main"], path)?.status.success() {
        return Ok(());
    }
    checked(git(&["init"], path)?, "Failed to initialize git repository")?;
    let head = git(&["symbolic-ref", "HEAD", "refs/heads/main"], path)?;
    checked(head, "Failed to set default branch to main").map(|_| ())
}

/// Add a git remote named `name` pointing at `url` (`git remote add <name> <url>`).
#[tauri::command]
pub fn git_add_remote(project_path: String, name: String, url: String) -> Result<(), String> {
    let output = git(&["remote", "add", &name, &url], Some(&project_path))?;
    checked(output, "Failed to add git remote").map(|_| ())
}

/// Stage all changes (`git add -A`) and create a commit with `message`
/// (`git commit -m <message>`). Returns `Err` on failure; callers decide whether
/// a failed commit is fatal (e.g. an empty tree producing "nothing to commit").
#[tauri::command]
pub fn git_commit_all(project_path: String, message: String) -> Result<(), String> {
    checked(git(&["add", "-A"], Some(&project_path))?, "Failed to stage changes")?;
    let output = git(&["commit", "-m", &message], Some(&project_path))?;
    checked(output, "Failed to commit").map(|_| ())
}

/// Get the URL of the `origin` remote (`git remote get-url origin`).
/// Returns `Ok(None)` when there is no such remote; `Err` on a real failure
/// (e.g. git missing, not a repository).
#[tauri::command]
pub fn git_remote_get(project_path: String) -> Result<Option<String>, String> {
    let output = git(&["remote", "get-url", "origin"], Some(&project_path))?;
    let stderr = String::from_utf8_lossy(&output.stderr).to_lowercase();
    // No origin remote configured is "no remote", not an error.
    if !output.status.success() && (stderr.contains("no such remote") || stderr.contains("not found")) {
        return Ok(None);
    }
    let url = checked(output, "Failed to get remote url")?.trim().to_string();
    Ok((!url.is_empty()).then_some(url))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// Build a fresh, unique temp directory per test (OS temp dir +
    /// nanosecond suffix) to avoid collisions across parallel runs. The OS
    /// reclaims temp space; we don't clean up explicitly.
    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("tiki-git-{}-{}", label, nanos));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn git_init_creates_dot_git_directory() {
        let dir = make_temp_dir("init");
        let path = dir.to_string_lossy().to_string();

        git_init(path).expect("git_init should succeed");

        assert!(
            dir.join(".git").is_dir(),
            "expected a .git directory under {}",
            dir.display()
        );
    }

    #[test]
    fn git_add_remote_then_get_round_trips() {
        let dir = make_temp_dir("remote-roundtrip");
        let path = dir.to_string_lossy().to_string();
        let url = "https://github.com/example/repo.git".to_string();

        git_init(path.clone()).expect("git_init should succeed");
        git_add_remote(path.clone(), "origin".to_string(), url.clone())
            .expect("git_add_remote should succeed");

        let got = git_remote_get(path).expect("git_remote_get should succeed");
        assert_eq!(got, Some(url));
    }

    #[test]
    fn git_remote_get_returns_none_when_no_remote() {
        let dir = make_temp_dir("remote-none");
        let path = dir.to_string_lossy().to_string();

        git_init(path.clone()).expect("git_init should succeed");

        let got = git_remote_get(path).expect("git_remote_get should succeed");
        assert_eq!(got, None);
    }
}
