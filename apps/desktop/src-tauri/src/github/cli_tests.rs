//! Every `gh`, `git` and `claude` command, run against `fake_cli`: what is
//! asked, how the answer is read, and what the user is told when it fails.

use super::fake_cli::{Answer::*, Fake};
use super::*;

const ISSUE: &str = r#"{"number":42,"title":"T","body":"B","state":"OPEN","labels":[],"url":"u","createdAt":"c","updatedAt":"d"}"#;
const NO_GH: &str = "GitHub CLI (gh) is not installed";

fn here() -> String {
    std::env::temp_dir().to_string_lossy().to_string()
}

fn err<T>(r: Result<T, String>) -> String {
    r.err().expect("should fail")
}

#[test]
fn lists_issues_with_defaults_and_in_the_project_folder() {
    let fake = Fake::new([Ok("[]"), Ok("not json")]);
    assert!(fetch_github_issues(None, None, None).unwrap().is_empty());
    assert!(err(fetch_github_issues(Some("all".into()), Some(5), Some(here()))).starts_with("Failed to parse issues"));
    let lines = fake.lines();
    assert!(lines[0].ends_with("--state open --limit 30"), "{lines:?}");
    assert!(lines[1].ends_with("--state all --limit 5"));
    let cwd = std::path::PathBuf::from(fake.calls()[1]["cwd"].as_str().unwrap());
    assert_eq!(cwd.canonicalize().unwrap(), std::env::temp_dir().canonicalize().unwrap());
}

#[test]
fn creating_an_issue_reads_it_back_by_the_number_in_the_url() {
    let fake = Fake::new([Ok("https://github.com/o/r/issues/42\n"), Ok(ISSUE)]);
    let made = create_github_issue("T".into(), Some("B".into()), vec!["bug".into(), "ui".into()], Some(here())).unwrap();
    assert_eq!((made.number, made.body.as_deref()), (42, Some("B")));
    let lines = fake.lines();
    assert_eq!(lines[0], "gh issue create --title T --body B --label bug --label ui");
    assert!(lines[1].starts_with("gh issue view 42 --json"));
}

#[test]
fn a_create_without_an_issue_url_is_an_error() {
    let _fake = Fake::new([Ok("done")]);
    assert_eq!(err(create_github_issue("T".into(), None, vec![], None)), "Failed to parse issue number from URL: done");
}

#[test]
fn writes_send_the_right_command_and_explain_failures() {
    let fake = Fake::new([Ok(""), Ok(""), Ok(""), Ok("")]);
    post_issue_comment(7, "hi".into(), Some(here())).unwrap();
    close_github_issue(7, Some(here())).unwrap();
    reopen_github_issue(7, None).unwrap();
    edit_github_issue(7, Some("T".into()), Some("B".into()), vec!["a".into()], vec!["b".into()], None).unwrap();
    assert_eq!(
        fake.lines(),
        [
            "gh issue comment 7 --body hi",
            "gh issue close 7",
            "gh issue reopen 7",
            "gh issue edit 7 --title T --body B --add-label a --remove-label b",
        ]
    );
    drop(fake);

    let _fake = Fake::new([Fail("you are not logged in"), Fail("not a git repository"), Fail("boom"), Missing]);
    assert!(err(post_issue_comment(7, "hi".into(), None)).contains("gh auth login"));
    assert!(err(create_github_issue("T".into(), None, vec![], None)).contains("Not in a GitHub repository"));
    assert_eq!(err(close_github_issue(7, None)), "Failed to close issue: boom");
    assert!(err(edit_github_issue(7, None, None, vec![], vec![], None)).contains(NO_GH));
}

#[test]
fn a_write_is_not_retried_on_a_rate_limit() {
    let fake = Fake::new([Fail("You have exceeded a secondary rate limit")]);
    assert!(err(post_issue_comment(7, "hi".into(), None)).starts_with("Failed to post comment"));
    assert_eq!(fake.calls().len(), 1);
}

#[test]
fn comments_may_be_absent() {
    let one = r#"[{"id":"1","author":{"login":"me"},"body":"b","createdAt":"c","url":"u"}]"#;
    let _fake = Fake::new([Ok("null\n"), Ok(""), Ok(one), Ok("{}")]);
    assert!(fetch_issue_comments(1, None).unwrap().is_empty());
    assert!(fetch_issue_comments(1, None).unwrap().is_empty());
    assert_eq!(fetch_issue_comments(1, Some(here())).unwrap()[0].author.login, "me");
    assert!(err(fetch_issue_comments(1, None)).starts_with("Failed to parse comments"));
}

#[test]
fn reads_retry_a_secondary_rate_limit_and_nothing_else() {
    let fake = Fake::new([Fail("secondary rate limit"), Fail("abuse detection"), Ok(ISSUE)]);
    assert_eq!(fetch_github_issue_by_number(42, None).unwrap().number, 42);
    assert_eq!(fake.calls().len(), 3);
    drop(fake);

    let fake = Fake::new((0..4).map(|_| Fail("secondary rate limit")));
    assert!(err(fetch_github_issue_by_number(42, Some(here()))).contains("secondary rate limit"));
    assert_eq!(fake.calls().len(), 4);
    drop(fake);

    let fake = Fake::new([Fail("API rate limit exceeded"), Fail("no git remotes found"), Fail(" odd "), Missing, Ok("?")]);
    assert!(err(fetch_github_issue_by_number(1, None)).contains("rate limit exceeded"));
    assert!(err(fetch_github_issue_by_number(1, None)).contains("Not in a GitHub repository"));
    assert_eq!(err(fetch_github_issue_by_number(1, None)), "gh CLI failed: odd");
    assert!(err(fetch_github_issue_by_number(1, None)).contains(NO_GH));
    assert!(err(fetch_github_issue_by_number(1, None)).starts_with("Failed to parse issue"));
    assert_eq!(fake.calls().len(), 4);
}

#[test]
fn a_command_that_cannot_start_says_why() {
    // The folder is a file, so the process cannot start there.
    let file = std::env::temp_dir().join(format!("tiki-not-a-dir-{}", std::process::id()));
    std::fs::write(&file, "").unwrap();
    let path = file.to_string_lossy().to_string();
    let _fake = Fake::new([Ok(""), Ok("")]);
    assert!(err(close_github_issue(1, Some(path.clone()))).starts_with("Failed to run gh CLI"));
    assert!(err(get_current_branch(Some(path))).starts_with("Failed to run git"));
    std::fs::remove_file(&file).ok();
}

#[test]
fn labels_releases_and_pull_requests_are_parsed() {
    let pr = r#"{"number":5,"title":"P","state":"OPEN","headRefName":"h","baseRefName":"main","url":"u","isDraft":false}"#;
    let list: &'static str = Box::leak(format!("[{pr}]").into_boxed_str());
    let fake = Fake::new([
        Ok(r#"[{"name":"bug","color":"f00"}]"#),
        Ok("x"),
        Ok(r#"[{"tagName":"v1","isDraft":false,"isPrerelease":false}]"#),
        Ok("x"),
        Ok(list),
        Ok("[]"),
        Ok("x"),
        Ok(pr),
        Ok("x"),
    ]);
    assert_eq!(fetch_github_labels(Some(here())).unwrap()[0].name, "bug");
    assert!(err(fetch_github_labels(None)).starts_with("Failed to parse labels"));
    assert_eq!(fetch_github_releases(None, Some(here())).unwrap()[0].tag_name, "v1");
    assert!(err(fetch_github_releases(Some(3), None)).starts_with("Failed to parse releases"));
    assert_eq!(fetch_github_prs(None, None, Some(here())).unwrap()[0].number, 5);
    assert!(fetch_github_prs(Some("all".into()), Some(9), None).unwrap().is_empty());
    assert!(err(fetch_github_prs(None, None, None)).starts_with("Failed to parse PR list"));
    assert_eq!(fetch_github_pr_detail(5, Some(here())).unwrap().number, 5);
    assert!(err(fetch_github_pr_detail(5, None)).starts_with("Failed to parse PR detail"));
    let lines = fake.lines();
    assert!(lines[2].ends_with("--limit 20") && lines[3].ends_with("--limit 3"));
    assert!(lines[4].ends_with("--state open --limit 30") && lines[5].ends_with("--state all --limit 9"));
}

#[test]
fn a_release_link_is_optional() {
    let _fake = Fake::new([Ok(r#"{"url":"https://x"}"#), Ok(r#"{"url":""}"#), Fail("release not found"), Ok("x")]);
    let url = |path| fetch_github_release_url("v1".into(), path);
    assert_eq!(url(Some(here())).unwrap().as_deref(), Some("https://x"));
    assert_eq!(url(None).unwrap(), None);
    assert_eq!(url(None).unwrap(), None);
    assert!(err(url(None)).starts_with("Failed to parse release url"));
}

#[test]
fn rate_limit_status_reports_the_three_buckets() {
    let ok = r#"{"resources":{"core":{"limit":5000,"used":1,"remaining":4999,"reset":9},"search":{"limit":30,"used":0,"remaining":30,"reset":9},"graphql":{"limit":5000,"used":0,"remaining":5000,"reset":9}}}"#;
    let _fake = Fake::new([Ok(ok), Fail("not logged in"), Ok("x"), Missing]);
    let status = fetch_rate_limit_status(Some(here())).unwrap();
    assert_eq!((status.core.remaining, status.search.limit), (4999, 30));
    assert!(status.fetched_at_epoch > 1_700_000_000);
    assert!(err(fetch_rate_limit_status(None)).contains("gh auth login"));
    assert!(err(fetch_rate_limit_status(None)).starts_with("Failed to parse rate_limit"));
    assert!(err(fetch_rate_limit_status(None)).contains(NO_GH));
}

#[test]
fn gh_auth_is_true_false_or_not_installed() {
    let _fake = Fake::new([Ok(""), Fail("no"), Missing]);
    assert!(check_gh_auth().unwrap());
    assert!(!check_gh_auth().unwrap());
    assert!(err(check_gh_auth()).contains(NO_GH));
}

#[test]
fn claude_is_found_on_path_first() {
    let fake = Fake::new([Ok("2.0")]);
    assert!(check_claude_cli().unwrap());
    assert!(fake.lines()[0].ends_with("claude --version"));
    drop(fake);
    let _fake = Fake::new((0..8).map(|_| Missing));
    assert!(!check_claude_cli().unwrap());
}

#[test]
fn enhancing_sends_the_prompt_on_stdin() {
    for (kind, asks_for) in [
        ("clarity", "Improve the clarity"),
        ("technical", "Add technical details"),
        ("simplify", "Simplify this"),
        ("acceptance", "Add acceptance criteria"),
    ] {
        let fake = Fake::new([Ok("2.0"), ReadStdin(" better \n")]);
        assert_eq!(enhance_issue_description("my text".into(), kind.into()).unwrap(), "better");
        let calls = fake.calls();
        let prompt = calls[1]["stdin"].as_str().unwrap();
        assert!(prompt.starts_with(asks_for) && prompt.ends_with("my text"), "{prompt}");
        assert!(fake.lines()[1].ends_with("-p"));
    }
}

#[test]
fn enhancing_explains_what_went_wrong() {
    let run = |kind: &str| err(enhance_issue_description("x".into(), kind.into()));
    assert_eq!(run("poetry"), "Unknown enhancement type: poetry");
    let fake = Fake::new((0..8).map(|_| Missing));
    assert!(run("clarity").starts_with("Claude CLI not found"));
    drop(fake);
    let _fake = Fake::new([Ok("2.0"), Missing]);
    assert!(run("clarity").starts_with("Failed to run Claude CLI"));
    let _fake = Fake::new([Ok("2.0"), Fail("no credit")]);
    assert_eq!(run("clarity"), "Claude enhancement failed: no credit");
}

#[test]
fn without_a_fake_gh_and_claude_never_start() {
    assert!(err(check_gh_auth()).contains(NO_GH));
    assert!(!check_claude_cli().unwrap());
}

#[test]
fn reads_the_branch_and_the_branch_list() {
    let _fake = Fake::new([Ok("main\n"), Ok("main\n\n topic \n"), Fail("fatal: not a git repository"), Fail("bad")]);
    assert_eq!(get_current_branch(Some(here())).unwrap(), "main");
    assert_eq!(list_git_branches(None).unwrap(), ["main", "topic"]);
    assert_eq!(err(list_git_branches(None)), "Not in a git repository.");
    assert_eq!(err(get_current_branch(None)), "Failed to get current branch: bad");
}

#[test]
fn an_old_git_gets_main_through_symbolic_ref() {
    let fake = Fake::new([Fail("unknown switch `b'"), Ok(""), Ok("")]);
    git_init(here()).unwrap();
    assert_eq!(fake.lines(), ["git init -b main", "git init", "git symbolic-ref HEAD refs/heads/main"]);
    drop(fake);
    let _fake = Fake::new([Fail("b"), Fail("denied"), Fail("b"), Ok(""), Fail("locked"), Missing]);
    assert_eq!(err(git_init(here())), "Failed to initialize git repository: denied");
    assert_eq!(err(git_init(here())), "Failed to set default branch to main: locked");
    assert!(err(git_init(here())).contains("Git is not installed"));
}

#[test]
fn commits_everything_and_reports_which_step_failed() {
    let fake = Fake::new([Ok(""), Ok(""), Fail("index locked"), Ok(""), Fail("no user.name"), Fail("already exists")]);
    git_commit_all(here(), "msg".into()).unwrap();
    assert_eq!(fake.lines(), ["git add -A", "git commit -m msg"]);
    assert_eq!(err(git_commit_all(here(), "m".into())), "Failed to stage changes: index locked");
    assert_eq!(err(git_commit_all(here(), "m".into())), "Failed to commit: no user.name");
    assert_eq!(err(git_add_remote(here(), "origin".into(), "u".into())), "Failed to add git remote: already exists");
}

#[test]
fn a_missing_origin_is_not_an_error() {
    let _fake = Fake::new([Ok("u\n"), Ok("\n"), Fail("error: No such remote 'origin'"), Fail("not a git repository"), Fail("odd")]);
    assert_eq!(git_remote_get(here()).unwrap().as_deref(), Some("u"));
    assert_eq!(git_remote_get(here()).unwrap(), None);
    assert_eq!(git_remote_get(here()).unwrap(), None);
    assert_eq!(err(git_remote_get(here())), "Not in a git repository.");
    assert_eq!(err(git_remote_get(here())), "Failed to get remote url: odd");
}
