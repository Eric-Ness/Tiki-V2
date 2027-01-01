use portable_pty::{native_pty_system, Child as PtyChild, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use crate::fs_utils::failed;

/// Event emitted when terminal produces output
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOutputEvent {
    pub id: String,
    pub data: String,
}

/// Event emitted when terminal exits
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalExitEvent {
    pub id: String,
    pub exit_code: Option<i32>,
}

/// What a terminal reports to the frontend.
#[derive(Debug)]
pub enum TerminalEvent {
    Output(TerminalOutputEvent),
    Exit(TerminalExitEvent),
}

/// A terminal session wrapping a pseudo-terminal
pub struct TerminalSession {
    number: u64,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    /// The shell process, until the reader thread takes it to wait for its exit
    child: Option<Box<dyn PtyChild + Send + Sync>>,
    /// Stop signal sender for the reader thread (set when streaming is started)
    stop_signal: Option<Sender<()>>,
}

impl TerminalSession {
    /// Create a new terminal session with the specified shell and working directory
    pub fn new(number: u64, shell: Option<String>, cwd: Option<String>) -> Result<Self, String> {
        let pty_system = native_pty_system();

        // Default terminal size
        let size = PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        };

        let pty_pair = pty_system.openpty(size).map_err(failed("Failed to open PTY"))?;

        // Build the shell command
        let mut cmd = if let Some(shell_path) = shell {
            CommandBuilder::new(shell_path)
        } else {
            // Platform-specific default shell
            #[cfg(windows)]
            {
                CommandBuilder::new("powershell.exe")
            }
            #[cfg(not(windows))]
            {
                CommandBuilder::new(std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string()))
            }
        };

        // Set working directory if specified
        if let Some(working_dir) = cwd {
            cmd.cwd(working_dir);
        }

        // Spawn the shell process
        let child = pty_pair
            .slave
            .spawn_command(cmd)
            .map_err(failed("Failed to spawn shell"))?;

        // Get the writer for sending input to the terminal
        let writer = pty_pair
            .master
            .take_writer()
            .map_err(failed("Failed to get PTY writer"))?;

        // Only the shell may hold the other end, or its exit would not end the output.
        Ok(Self {
            number,
            master: pty_pair.master,
            writer,
            child: Some(child),
            stop_signal: None,
        })
    }

    /// Write data to the terminal
    pub fn write(&mut self, data: &str) -> Result<(), String> {
        self.writer
            .write_all(data.as_bytes())
            .map_err(failed("Failed to write to PTY"))?;
        self.writer
            .flush()
            .map_err(failed("Failed to flush PTY"))?;
        Ok(())
    }

    /// Resize the terminal
    pub fn resize(&self, rows: u16, cols: u16) -> Result<(), String> {
        let size = PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        };
        self.master
            .resize(size)
            .map_err(failed("Failed to resize PTY"))
    }

    /// Take the reader for output streaming (can only be called once)
    pub fn take_reader(&self) -> Result<Box<dyn Read + Send>, String> {
        self.master
            .try_clone_reader()
            .map_err(failed("Failed to get PTY reader"))
    }

    /// Set the stop signal sender for cleanup
    pub fn set_stop_signal(&mut self, sender: Sender<()>) {
        self.stop_signal = Some(sender);
    }

    /// Signal the reader thread to stop
    pub fn stop_reader(&mut self) {
        if let Some(sender) = self.stop_signal.take() {
            // The reader may already have ended by itself.
            let _ = sender.send(());
        }
    }
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        // Signal reader thread to stop
        self.stop_reader();
    }
}

/// Manages multiple terminal sessions
pub struct TerminalManager {
    /// Number of the next session: an id can be reused, a number never is.
    next: u64,
    sessions: HashMap<String, TerminalSession>,
}

impl TerminalManager {
    /// Create a new terminal manager
    fn new() -> Self {
        Self {
            next: 0,
            sessions: HashMap::new(),
        }
    }

    /// Create a new terminal session with the given ID
    pub fn create_session(
        &mut self,
        id: String,
        shell: Option<String>,
        cwd: Option<String>,
    ) -> Result<(), String> {
        if self.sessions.contains_key(&id) {
            return Err(format!("Terminal session '{}' already exists", id));
        }

        log::info!("Creating terminal session '{}'", id);
        self.next += 1;
        let session = TerminalSession::new(self.next, shell, cwd)?;
        self.sessions.insert(id.clone(), session);
        log::info!("Terminal session '{}' created successfully", id);
        Ok(())
    }

    /// Get a mutable reference to a terminal session
    pub fn get_session_mut(&mut self, id: &str) -> Option<&mut TerminalSession> {
        self.sessions.get_mut(id)
    }

    /// Get an immutable reference to a terminal session
    pub fn get_session(&self, id: &str) -> Option<&TerminalSession> {
        self.sessions.get(id)
    }

    /// Remove and return a terminal session
    pub fn remove_session(&mut self, id: &str) -> Option<TerminalSession> {
        log::info!("Removing terminal session '{}'", id);
        let session = self.sessions.remove(id);
        if session.is_some() {
            log::info!("Terminal session '{}' removed", id);
        }
        session
    }
}

impl TerminalManager {
    /// Forget session `number` after its shell exited, letting the reader finish.
    /// Nothing when it was destroyed, even if its id is in use again.
    /// Returns it: dropping it can wait for the reader, so not under the lock.
    fn take_exited(&mut self, id: &str, number: u64) -> Option<TerminalSession> {
        self.sessions.get(id).filter(|s| s.number == number)?;
        let mut session = self.remove_session(id)?;
        session.stop_signal = None;
        Some(session)
    }
}

/// Lock the global terminal manager. A panic elsewhere must not take every
/// terminal down with it, so a poisoned lock is still used.
pub fn terminal_manager() -> MutexGuard<'static, TerminalManager> {
    static MANAGER: OnceLock<Mutex<TerminalManager>> = OnceLock::new();
    let manager = MANAGER.get_or_init(|| Mutex::new(TerminalManager::new()));
    manager.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Whole characters out of a byte stream whose reads can end mid-character.
#[derive(Default)]
struct Utf8Stream {
    /// Start of a character whose remaining bytes have not arrived yet.
    partial: Vec<u8>,
}

impl Utf8Stream {
    fn push(&mut self, bytes: &[u8], out: &mut String) {
        self.partial.extend_from_slice(bytes);
        let keep_from = match std::str::from_utf8(&self.partial) {
            Ok(_) => self.partial.len(),
            // Cut off mid-character: carry those bytes over.
            Err(e) if e.error_len().is_none() => e.valid_up_to(),
            // Garbage in the middle: replace it, recovery is best-effort.
            Err(_) => self.partial.len(),
        };
        let rest = self.partial.split_off(keep_from);
        out.push_str(&String::from_utf8_lossy(&self.partial));
        self.partial = rest;
    }

    /// At the end a partial character is garbage: U+FFFD is the right rendering.
    fn finish(&mut self, out: &mut String) {
        out.push_str(&String::from_utf8_lossy(&std::mem::take(&mut self.partial)));
    }
}

/// Coalesce window. Short enough that keystroke echo / shell prompts feel
/// immediate (~4ms floor), but the 64KB size threshold below still bounds
/// IPC volume during bursts (tab-completion, file dumps). See #264.
const FLUSH_INTERVAL: Duration = Duration::from_millis(4);
const FLUSH_SIZE_BYTES: usize = 64 * 1024;

/// Pass everything `reader` yields to `output`, in coalesced chunks, until the
/// stream ends (true) or `stop` is signalled (false).
///
/// A PTY read blocks until the shell prints more, so it has a thread of its own:
/// otherwise the end of a burst would wait here for the next output.
fn pump_output(mut reader: Box<dyn Read + Send>, stop: &Receiver<()>, mut output: impl FnMut(String)) -> bool {
    let (bytes_tx, bytes) = mpsc::sync_channel::<Vec<u8>>(64);
    std::thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        // Linux ends the stream with an error, Windows with an empty read.
        while let Ok(n) = reader.read(&mut buffer) {
            if n == 0 || bytes_tx.send(buffer[..n].to_vec()).is_err() {
                break;
            }
        }
    });

    let mut utf8 = Utf8Stream::default();
    let mut pending = String::new();
    let mut last_flush = Instant::now();
    while let Ok(first) = bytes.recv() {
        utf8.push(&first, &mut pending);
        // After a pause the interval is already over, so an echo goes out at once.
        while pending.len() < FLUSH_SIZE_BYTES {
            let wait = FLUSH_INTERVAL.saturating_sub(last_flush.elapsed());
            let Ok(more) = bytes.recv_timeout(wait) else { break };
            utf8.push(&more, &mut pending);
        }
        if stop.try_recv().is_ok() {
            return false;
        }
        if !pending.is_empty() {
            output(std::mem::take(&mut pending));
            last_flush = Instant::now();
        }
    }
    utf8.finish(&mut pending);
    if !pending.is_empty() {
        output(pending);
    }
    // Destroying the session also ends the stream.
    stop.try_recv().is_err()
}

/// Start the thread that reports a session's output, and its exit unless the
/// session was destroyed first.
pub fn start_output_reader(
    id: String,
    emit: impl Fn(TerminalEvent) + Send + 'static,
) -> Result<(), String> {
    let mut manager = terminal_manager();
    let session = manager
        .get_session_mut(&id)
        .ok_or_else(|| format!("Terminal session '{}' not found", id))?;
    let reader = session.take_reader()?;
    let (stop_tx, stop_rx) = mpsc::channel::<()>();
    session.set_stop_signal(stop_tx);
    let number = session.number;
    let child = session.child.take();
    drop(manager);

    // Windows keeps the output open until the terminal is closed, so the exit
    // is seen here, not by the reader. Closing flushes what is left to it.
    let (exit_tx, exit_rx) = mpsc::channel();
    let waiting_for = id.clone();
    std::thread::spawn(move || {
        let status = child.and_then(|mut c| c.wait().ok());
        let _ = exit_tx.send(status.map(|s| s.exit_code() as i32));
        let exited = terminal_manager().take_exited(&waiting_for, number);
        drop(exited);
    });

    std::thread::spawn(move || {
        let output = |data| emit(TerminalEvent::Output(TerminalOutputEvent { id: id.clone(), data }));
        if pump_output(reader, &stop_rx, output) {
            let exit_code = exit_rx.recv().ok().flatten();
            log::info!("Terminal '{}' exited (exit_code: {:?})", id, exit_code);
            emit(TerminalEvent::Exit(TerminalExitEvent { id, exit_code }));
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::io::{Error, ErrorKind};

    /// Plays back one result per read.
    struct Script(VecDeque<Result<Vec<u8>, ErrorKind>>);
    impl Read for Script {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let bytes = self.0.pop_front().unwrap_or(Ok(Vec::new())).map_err(Error::from)?;
            buf[..bytes.len()].copy_from_slice(&bytes);
            Ok(bytes.len())
        }
    }

    fn pump(reads: Vec<Result<&[u8], ErrorKind>>) -> String {
        log::set_max_level(log::LevelFilter::Trace);
        let script = Script(reads.into_iter().map(|r| r.map(<[u8]>::to_vec)).collect());
        let (_stop, stopped) = mpsc::channel();
        let mut seen = String::new();
        assert!(pump_output(Box::new(script), &stopped, |s| seen.push_str(&s)));
        seen
    }

    #[test]
    fn a_character_split_across_reads_arrives_whole() {
        let bytes = "aé漢z".as_bytes();
        let each: Vec<_> = bytes.chunks(1).map(Ok).collect();
        assert_eq!(pump(each), "aé漢z");
    }

    #[test]
    fn garbage_is_replaced_and_later_text_survives() {
        assert_eq!(pump(vec![Ok(b"a\xffb"), Ok(b"c")]), "a\u{fffd}bc");
        assert_eq!(pump(vec![Ok(b"a\xc3")]), "a\u{fffd}", "cut off at the end");
        assert_eq!(pump(vec![Ok(b"\xc3")]), "\u{fffd}", "nothing to show until the end");
    }

    #[test]
    fn output_before_a_failing_read_is_not_lost() {
        assert_eq!(pump(vec![Ok(b"one"), Ok(b"two"), Err(ErrorKind::Other)]), "onetwo");
    }

    /// Blocks until there is something to read, as a PTY does.
    struct Live(Receiver<&'static [u8]>);
    impl Read for Live {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            self.0.recv().map_or(Ok(0), |mut bytes| bytes.read(buf))
        }
    }

    #[test]
    fn the_end_of_a_burst_does_not_wait_for_more_output() {
        let (shell, reads) = mpsc::channel::<&[u8]>();
        let (seen_tx, seen) = mpsc::channel();
        let (_stop, stopped) = mpsc::channel();
        let pump = std::thread::spawn(move || pump_output(Box::new(Live(reads)), &stopped, |s| seen_tx.send(s).unwrap()));
        let mut got = String::new();
        for burst in ["a", "b", "c"] {
            shell.send(burst.as_bytes()).unwrap();
        }
        while got != "abc" {
            got += &seen.recv_timeout(Duration::from_secs(10)).expect("output is stuck");
        }
        drop(shell);
        assert!(pump.join().unwrap());
    }

    #[test]
    fn an_exit_does_not_close_a_newer_session_with_the_same_id() {
        let mut manager = TerminalManager::new();
        manager.create_session("t".into(), None, None).unwrap();
        assert!(manager.take_exited("t", 99).is_none());
        assert!(manager.get_session("t").is_some());
        assert!(manager.take_exited("t", 1).is_some());
        assert!(manager.get_session("t").is_none());
    }

    #[test]
    fn a_stop_signal_ends_the_pump_without_an_exit() {
        let (stop, stopped) = mpsc::channel();
        stop.send(()).unwrap();
        let script = Script(VecDeque::from([Ok(b"late".to_vec())]));
        assert!(!pump_output(Box::new(script), &stopped, |_| panic!("no output after stop")));
    }
}
