use super::*;
use crate::shell::process_tree::background_command;
use crate::test_helpers::TestWorkspace;

const ROLE: &str = "CODEPAPR_TEST_PIPE_HOLDER";

fn fixture(role: &str) -> Command {
    let mut cmd = background_command(std::env::current_exe().unwrap());
    cmd.args([
        "--exact",
        "shell::background::command_tree_tests::pipe_holder",
        "--nocapture",
    ])
    .env(ROLE, role)
    .stdin(Stdio::null());
    cmd
}

#[expect(
    clippy::zombie_processes,
    reason = "This short-lived fixture must exit before its descendant to exercise wrapper cleanup"
)]
fn exit_before_child(command: &mut Command) {
    let _ = command.spawn().unwrap();
}

#[test]
fn pipe_holder() {
    let Ok(role) = std::env::var(ROLE) else {
        return;
    };
    match role.as_str() {
        "write" | "ignore" => {
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            if role == "ignore" {
                // SAFETY: only this short-lived fixture process changes its
                // own signal disposition, without installing a callback.
                unsafe { libc::signal(libc::SIGTERM, libc::SIG_IGN) };
            }
            println!("child ready");
            thread::sleep(Duration::from_secs(2));
            println!("child completed");
        }
        "wait" => {
            fixture("write").status().unwrap();
        }
        "wait-ignoring" => {
            fixture("ignore").status().unwrap();
        }
        "orphan" => {
            // The wrapper exits while a descendant still owns both output pipes.
            exit_before_child(&mut fixture("write"));
        }
        "detach" => {
            exit_before_child(
                fixture("record")
                    .stdout(Stdio::null())
                    .stderr(Stdio::null()),
            );
        }
        "record" => {
            thread::sleep(Duration::from_millis(400));
            fs::write("detached.txt", b"done").unwrap();
        }
        _ => unreachable!(),
    }
}

fn run(role: &str, cwd: &Path, cancel: bool) -> (Option<i32>, String, String, bool) {
    let mut cmd = fixture(role);
    cmd.current_dir(cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    prepare_new_process_group(&mut cmd);
    let flag = Arc::new(AtomicBool::new(false));
    if cancel {
        let signal = flag.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(600));
            signal.store(true, Ordering::Relaxed);
        });
    }
    let timeout = Duration::from_secs(if cancel { 8 } else { 1 });
    let process = cmd.spawn().map(ProcessTree::private).unwrap();
    collect_process_output(process, timeout, Some(flag)).unwrap()
}

#[test]
fn cancelling_a_wrapper_stops_its_child_and_keeps_previous_output() {
    let ws = TestWorkspace::new("cancel-tree");
    let (_, out, _, timed_out) = run("wait", &ws.path, true);
    assert!(timed_out && out.contains("child ready"), "{out}");
    assert!(!out.contains("child completed"), "{out}");
}

#[test]
fn timing_out_a_wrapper_stops_its_child() {
    let ws = TestWorkspace::new("timeout-tree");
    let (_, out, _, timed_out) = run("wait", &ws.path, false);
    assert!(timed_out && out.contains("child ready"), "{out}");
    assert!(!out.contains("child completed"), "{out}");
}

#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
#[test]
fn timeout_still_applies_when_a_child_holds_a_finished_wrappers_pipes() {
    let ws = TestWorkspace::new("output-pipe-tree");
    let (_, out, _, timed_out) = run("orphan", &ws.path, false);
    assert!(timed_out && out.contains("child ready"), "{out}");
    assert!(!out.contains("child completed"), "{out}");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn a_child_ignoring_sigterm_is_stopped_after_its_wrapper_exits() {
    let ws = TestWorkspace::new("signal-resistant-tree");
    let (_, out, _, timed_out) = run("wait-ignoring", &ws.path, true);
    assert!(timed_out && out.contains("child ready"), "{out}");
    assert!(!out.contains("child completed"), "{out}");
}

#[test]
fn normal_completion_preserves_an_explicitly_detached_child() {
    let ws = TestWorkspace::new("detached-tree");
    let (status, _, _, timed_out) = run("detach", &ws.path, false);
    assert_eq!(status, Some(0));
    assert!(!timed_out);
    assert!((0..100).any(|_| {
        thread::sleep(Duration::from_millis(20));
        ws.file_path("detached.txt").exists()
    }));
}
