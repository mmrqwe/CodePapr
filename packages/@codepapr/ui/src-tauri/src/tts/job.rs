//! A job owns its child handle until reaped. Claim the slot on the command
//! thread, so a cancel arriving before the worker starts cannot be lost.
use super::server::ServerProcess;
use codepapr_core::shared::lock;
use std::{
    io::{BufRead, BufReader, Read},
    process::{Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};

pub(super) struct Slot(Mutex<Option<Arc<ServerProcess>>>);

pub(super) struct Job<'a> {
    slot: &'a Slot,
    pub process: Arc<ServerProcess>,
}

impl Slot {
    pub const fn new() -> Self {
        Self(Mutex::new(None))
    }

    pub fn begin(&self, name: &str) -> Result<Job<'_>, String> {
        let mut current = lock(&self.0);
        if current.is_some() {
            return Err(format!("TTS {name} is already in progress"));
        }
        let process = Arc::new(ServerProcess::default());
        *current = Some(process.clone());
        Ok(Job {
            slot: self,
            process,
        })
    }

    pub fn process(&self) -> Result<Arc<ServerProcess>, String> {
        lock(&self.0)
            .clone()
            .ok_or_else(|| "No active TTS job".into())
    }

    pub fn cancelled(&self) -> bool {
        self.process()
            .and_then(|process| process.check_active())
            .is_err()
    }

    pub fn cancel(&self) {
        if let Ok(process) = self.process() {
            let _ = process.cancel();
        }
    }
}

impl Drop for Job<'_> {
    fn drop(&mut self) {
        let _ = self.process.cancel();
        lock(&self.slot.0).take();
    }
}

/// Handle non-UTF-8 output without blocking the child on a full pipe.
pub(super) fn read_lines(pipe: impl Read, mut emit: impl FnMut(&str)) {
    const MAX_LINE: u64 = 8192;
    let mut reader = BufReader::new(pipe);
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        let Ok(n) = reader.by_ref().take(MAX_LINE).read_until(b'\n', &mut bytes) else {
            break;
        };
        if n == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&bytes);
        if !line.trim().is_empty() {
            emit(line.trim_end());
        }
        if n == MAX_LINE as usize
            && bytes.last() != Some(&b'\n')
            && reader.skip_until(b'\n').is_err()
        {
            break;
        }
    }
}

pub(super) fn run(
    process: &Arc<ServerProcess>,
    mut command: Command,
    stdout: impl FnMut(&str) + Send + 'static,
    stderr: impl FnMut(&str) + Send + 'static,
) -> Result<(), String> {
    use codepapr_core::shell::process_tree::{
        prepare_new_process_group, prepare_parent_death_signal,
    };
    prepare_new_process_group(&mut command);
    prepare_parent_death_signal(&mut command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let (out, err) = process.launch(&mut command)?;
    let (done, finished) = mpsc::channel::<()>();
    let second = done.clone();
    thread::spawn(move || {
        read_lines(out.expect("stdout piped"), stdout);
        drop(done);
    });
    thread::spawn(move || {
        read_lines(err.expect("stderr piped"), stderr);
        drop(second);
    });

    let result = loop {
        match process.try_wait() {
            Ok(Some(status)) if status.success() => break Ok(()),
            Ok(Some(status)) => break Err(format!("Command exited with {status}")),
            Ok(None) => thread::sleep(Duration::from_millis(100)),
            Err(err) => break Err(err),
        }
    };
    process.stop_child()?;
    // Flush normal output but never wait forever on an inherited pipe.
    let _ = finished.recv_timeout(Duration::from_millis(500));
    process.check_active()?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use codepapr_core::shell::process_tree::background_command;

    #[test]
    fn immediate_cancel_and_duplicate_start_cannot_steal_the_next_child() {
        let slot = Slot::new();
        let first = slot.begin("fixture").unwrap();
        let stale = first.process.clone();
        assert!(slot.begin("duplicate").is_err());
        slot.cancel();
        assert!(slot.cancelled());
        let command = background_command("missing-fixture-command");
        assert!(run(&stale, command, |_| {}, |_| {})
            .unwrap_err()
            .contains("cancelled"));
        drop(first);
        let second = slot.begin("replacement").unwrap();
        stale.cancel().unwrap();
        assert!(second.process.check_active().is_ok());
        assert!(!slot.cancelled());
    }

    #[test]
    fn cancellation_reaps_only_the_owned_fixture_and_allows_a_restart() {
        let slot = Slot::new();
        let job = slot.begin("fixture").unwrap();
        let mut child = background_command(std::env::current_exe().unwrap());
        child.args([
            "--exact",
            "tts::server::tests::controlled_tts_child",
            "--ignored",
            "--nocapture",
        ]);
        let (started, ready) = mpsc::channel();
        thread::scope(|scope| {
            let child = scope.spawn(|| {
                run(
                    &job.process,
                    child,
                    move |_| {
                        let _ = started.send(());
                    },
                    |_| {},
                )
            });
            let started = ready.recv_timeout(Duration::from_secs(4));
            slot.cancel();
            assert!(started.is_ok());
            assert!(child.join().unwrap().unwrap_err().contains("cancelled"));
        });
        drop(job);
        let next = slot.begin("fixture").unwrap();
        for _ in 0..2 {
            let mut probe = background_command(std::env::current_exe().unwrap());
            probe.args(["--list", "--exact", "fixture-not-run"]);
            run(&next.process, probe, |_| {}, |_| {}).unwrap();
        }
    }

    #[test]
    fn output_is_bounded_and_survives_malformed_log_bytes() {
        let mut bytes = vec![b'a'; 100_000];
        bytes.extend_from_slice(b"\n\xff\nnext\r\n");
        let mut lines = vec![];
        read_lines(bytes.as_slice(), |line| lines.push(line.to_string()));
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0].len(), 8192);
        assert_eq!(lines[2], "next");
    }
}
