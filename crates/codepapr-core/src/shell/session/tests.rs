use super::*;
use std::{sync::mpsc, thread, time::Duration};

// Use the current test binary as a child of cmd, without requiring Node or a
// live network. Its inherited stdin keeps writes blocked if only cmd is killed.
#[cfg(windows)]
#[test]
fn hold_stdin() {
    if std::env::var_os("CODEPAPR_TEST_HOLD_SHELL_STDIN").is_some() {
        println!("holding shell input");
        thread::sleep(Duration::from_secs(8));
    }
}

#[test]
fn closing_a_busy_session_releases_its_writer_and_preserves_its_peer() {
    let exe = std::env::current_exe().unwrap();
    let directory = exe.parent().unwrap().to_string_lossy().into_owned();
    #[cfg(windows)]
    let (shell, command) = (
        "cmd.exe",
        format!(
            "set CODEPAPR_TEST_HOLD_SHELL_STDIN=1\r\n.\\{} --exact shell::session::tests::hold_stdin --nocapture",
            exe.file_name().unwrap().to_string_lossy()
        ),
    );
    #[cfg(unix)]
    let (shell, command) = ("/bin/sh", "echo 'holding shell input'; sleep 8".to_string());
    let open = || {
        open_shell_session(directory.clone(), Some(shell.into()))
            .unwrap()
            .session_id
    };
    let session = open();
    let peer = open();
    let stdin = with_shell_sessions(|sessions| Ok(Arc::clone(&sessions[&session].stdin))).unwrap();
    write_shell_payload(&session, &stdin, command).unwrap();
    let ready = (0..150).any(|_| {
        thread::sleep(Duration::from_millis(20));
        read_shell_output(session.clone())
            .unwrap()
            .output_tail
            .contains("holding shell input")
    });
    let (tx, rx) = mpsc::channel();
    let writing = session.clone();
    thread::spawn(move || {
        let result = write_shell_payload(&writing, &stdin, " ".repeat(1024 * 1024));
        let _ = tx.send(result.map(|_| ()));
    });
    let blocked = rx.recv_timeout(Duration::from_millis(100)).is_err();
    let closed = close_shell_session(session).unwrap();
    let released = rx.recv_timeout(Duration::from_secs(2));
    let peer_closed = close_shell_session(peer).unwrap();
    assert!(ready && blocked, "fixture did not hold the session pipe");
    assert!(closed.closed && peer_closed.closed);
    assert!(
        matches!(released, Ok(Err(_))),
        "writer still waiting: {released:?}"
    );
}
