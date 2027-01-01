use super::{start_output_reader, terminal_manager, TerminalEvent};

/// Create a new terminal session that reports through `emit`
/// (the `create_terminal` command is in `app.rs`).
pub fn open_terminal(
    emit: impl Fn(TerminalEvent) + Send + 'static,
    id: String,
    shell: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    log::info!(
        "create_terminal called: id='{}', shell={:?}, cwd={:?}", id, shell, cwd
    );

    // Validate id is not empty
    if id.is_empty() {
        return Err("Terminal ID cannot be empty".to_string());
    }

    terminal_manager().create_session(id.clone(), shell, cwd)?;
    start_output_reader(id, emit)
}

/// Write data to a terminal session
#[tauri::command]
pub fn write_terminal(id: String, data: String) -> Result<(), String> {
    // Validate inputs
    if id.is_empty() {
        return Err("Terminal ID cannot be empty".to_string());
    }

    let mut guard = terminal_manager();
    let session = guard
        .get_session_mut(&id)
        .ok_or_else(|| format!("Terminal session '{}' not found. It may have been destroyed or exited.", id))?;
    session.write(&data)
}

/// Resize a terminal session
#[tauri::command]
pub fn resize_terminal(id: String, rows: u16, cols: u16) -> Result<(), String> {
    log::info!("resize_terminal called: id='{}', rows={}, cols={}", id, rows, cols);

    // Validate inputs
    if id.is_empty() {
        return Err("Terminal ID cannot be empty".to_string());
    }
    if rows == 0 || cols == 0 {
        return Err(format!(
            "Invalid terminal dimensions: rows={}, cols={}. Both must be greater than 0.",
            rows, cols
        ));
    }

    let guard = terminal_manager();
    let session = guard
        .get_session(&id)
        .ok_or_else(|| format!("Terminal session '{}' not found. It may have been destroyed or exited.", id))?;
    session.resize(rows, cols)?;

    log::info!("Terminal '{}' resized to {}x{}", id, cols, rows);
    Ok(())
}

/// Destroy a terminal session
#[tauri::command]
pub fn destroy_terminal(id: String) -> Result<(), String> {
    log::info!("destroy_terminal called: id='{}'", id);

    // Validate id
    if id.is_empty() {
        return Err("Terminal ID cannot be empty".to_string());
    }

    let mut guard = terminal_manager();
    guard
        .remove_session(&id)
        .ok_or_else(|| format!("Terminal session '{}' not found. It may have already been destroyed or exited.", id))?;

    log::info!("Terminal '{}' destroyed", id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{channel, Receiver};
    use std::time::Duration;

    fn shell() -> Option<String> {
        Some(if cfg!(windows) { "cmd.exe" } else { "/bin/sh" }.to_string())
    }

    fn open(id: &str, shell: Option<String>) -> Receiver<TerminalEvent> {
        log::set_max_level(log::LevelFilter::Trace);
        let (tx, rx) = channel();
        let emit = move |e| drop(tx.send(e));
        open_terminal(emit, id.into(), shell, Some(std::env::temp_dir().to_string_lossy().into())).unwrap();
        rx
    }

    /// Output until `text` shows up.
    fn wait_for(rx: &Receiver<TerminalEvent>, text: &str) {
        let mut seen = String::new();
        while !seen.contains(text) {
            match rx.recv_timeout(Duration::from_secs(30)).expect("terminal went quiet") {
                TerminalEvent::Output(o) => seen.push_str(&o.data),
                TerminalEvent::Exit(e) => panic!("exited early: {e:?} after {seen}"),
            }
        }
    }

    #[test]
    fn a_shell_echoes_resizes_and_is_destroyed() {
        let rx = open("t-echo", shell());
        write_terminal("t-echo".into(), "echo ti${X}ki-%OS%-$((40+2))\r\n".into()).unwrap();
        wait_for(&rx, if cfg!(windows) { "Windows_NT" } else { "-42" });
        resize_terminal("t-echo".into(), 40, 120).unwrap();
        let (again, _) = (open_terminal(|_| (), "t-echo".into(), shell(), None), ());
        assert_eq!(again.unwrap_err(), "Terminal session 't-echo' already exists");
        destroy_terminal("t-echo".into()).unwrap();
        // Destroying is not an exit: the channel closes without one.
        while let Ok(event) = rx.recv_timeout(Duration::from_secs(30)) {
            assert!(matches!(event, TerminalEvent::Output(_)), "{event:?}");
        }
        assert!(write_terminal("t-echo".into(), "x".into()).unwrap_err().contains("not found"));
    }

    #[test]
    fn a_shell_that_exits_reports_its_code_and_is_forgotten() {
        let rx = open("t-exit", shell());
        write_terminal("t-exit".into(), "exit 7\r\n".into()).unwrap();
        let code = loop {
            if let TerminalEvent::Exit(e) = rx.recv_timeout(Duration::from_secs(30)).expect("no exit event") {
                break e.exit_code;
            }
        };
        assert_eq!(code, Some(7));
        assert!(destroy_terminal("t-exit".into()).unwrap_err().contains("not found"));
    }

    #[test]
    fn the_default_shell_starts() {
        let rx = open("t-default", None);
        assert!(rx.recv_timeout(Duration::from_secs(30)).is_ok());
        destroy_terminal("t-default".into()).unwrap();
    }

    #[test]
    fn bad_calls_are_refused() {
        let none = || open_terminal(|_| (), "".into(), None, None);
        for r in [none(), write_terminal("".into(), "x".into()), resize_terminal("".into(), 1, 1), destroy_terminal("".into())] {
            assert_eq!(r.unwrap_err(), "Terminal ID cannot be empty");
        }
        assert!(resize_terminal("t".into(), 0, 5).unwrap_err().contains("Invalid terminal dimensions"));
        assert!(resize_terminal("t-gone".into(), 5, 5).unwrap_err().contains("not found"));
        assert!(start_output_reader("t-gone".into(), |_| ()).unwrap_err().contains("not found"));
        let missing = open_terminal(|_| (), "t-bad".into(), Some("tiki-no-such-shell".into()), None);
        assert!(missing.unwrap_err().starts_with("Failed to spawn shell"));
    }
}
