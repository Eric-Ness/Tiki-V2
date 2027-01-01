//! Test double for `gh`, `git` and `claude`. `hidden_command` is the only place
//! that starts a process, so it asks this module what to run: a test queues
//! answers with `Fake::new` and reads the calls back. Each command gets the next
//! answer, played by `node -e` (Node is required to build the app anyway).
//!
//! Without a fake, `gh` and `claude` do not start at all, so a test can never
//! reach the developer's GitHub login or Claude session. `git` runs for real.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};

const PLAYER: &str = r#"
const fs = require('fs'), e = process.env, [program, ...args] = process.argv.slice(1);
const stdin = e.FAKE_STDIN ? fs.readFileSync(0, 'utf8') : null;
fs.appendFileSync(e.FAKE_LOG, JSON.stringify({ program, args, cwd: process.cwd(), stdin }) + '\n');
process.stdout.write(e.FAKE_OUT); process.stderr.write(e.FAKE_ERR); process.exitCode = +e.FAKE_CODE;
"#;
const MISSING: &str = "tiki-test-missing-cli";

pub(crate) enum Answer {
    Ok(&'static str),
    Fail(&'static str),
    /// Like `Ok`, and records what the caller wrote to stdin.
    ReadStdin(&'static str),
    /// The program is not installed.
    Missing,
}

struct Active {
    log: PathBuf,
    answers: VecDeque<Answer>,
}

thread_local!(static ACTIVE: RefCell<Option<Active>> = const { RefCell::new(None) });

/// Answers every command this thread starts until dropped.
pub(crate) struct Fake {
    log: PathBuf,
}

impl Fake {
    pub(crate) fn new(answers: impl IntoIterator<Item = Answer>) -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        log::set_max_level(log::LevelFilter::Trace);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let log = std::env::temp_dir().join(format!("tiki-fake-{}-{}.log", std::process::id(), n));
        let _ = std::fs::remove_file(&log);
        let answers = answers.into_iter().collect();
        ACTIVE.with(|a| *a.borrow_mut() = Some(Active { log: log.clone(), answers }));
        Fake { log }
    }

    /// The calls so far: `{program, args, cwd, stdin}`.
    pub(crate) fn calls(&self) -> Vec<serde_json::Value> {
        let text = std::fs::read_to_string(&self.log).unwrap_or_default();
        text.lines().map(|l| serde_json::from_str(l).unwrap()).collect()
    }

    /// Each call as `program arg arg ...`.
    pub(crate) fn lines(&self) -> Vec<String> {
        let words = |c: &serde_json::Value| {
            let args = c["args"].as_array().unwrap().iter().map(|a| a.as_str().unwrap());
            std::iter::once(c["program"].as_str().unwrap()).chain(args).collect::<Vec<_>>().join(" ")
        };
        self.calls().iter().map(words).collect()
    }
}

impl Drop for Fake {
    fn drop(&mut self) {
        ACTIVE.with(|a| a.borrow_mut().take());
        let _ = std::fs::remove_file(&self.log);
    }
}

/// The program `hidden_command` should start for `program`, and the answer to
/// load into it with `prepare`.
pub(super) fn redirect(program: &str) -> (String, Option<(Answer, PathBuf)>) {
    ACTIVE.with(|a| match a.borrow_mut().as_mut() {
        None if program == "git" => (program.to_string(), None),
        None => (MISSING.to_string(), None),
        Some(active) => match active.answers.pop_front().expect("unexpected command") {
            Answer::Missing => (MISSING.to_string(), None),
            answer => ("node".to_string(), Some((answer, active.log.clone()))),
        },
    })
}

pub(super) fn prepare(cmd: &mut Command, program: &str, answer: Answer, log: PathBuf) {
    let (code, out, err, stdin) = match answer {
        Answer::Ok(out) => ("0", out, "", ""),
        Answer::ReadStdin(out) => ("0", out, "", "1"),
        Answer::Fail(err) => ("1", "", err, ""),
        Answer::Missing => unreachable!("redirect handles Missing"),
    };
    cmd.args(["-e", PLAYER, "--", program]).env("FAKE_LOG", log);
    cmd.env("FAKE_CODE", code).env("FAKE_OUT", out).env("FAKE_ERR", err).env("FAKE_STDIN", stdin);
}
