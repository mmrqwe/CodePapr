use std::{
    ffi::OsStr,
    process::{Child, Command},
    time::{Duration, Instant},
};

/// Start a CodePapr-managed helper with no separate Windows console. Callers
/// still choose how to pipe I/O and manage the process tree.
pub fn background_command(program: impl AsRef<OsStr>) -> Command {
    let mut command = Command::new(program);
    hide_console_window(&mut command);
    command
}

fn hide_console_window(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = command;
}

/// 让命令在独立进程组中启动（Unix）。停止/超时时据此杀整个进程树：
/// 只杀直接子进程（shell 包装器）会让真正的工作进程（`npm run dev`、
/// `vite`、管道下游等）变成孤儿继续运行、占用端口。
#[cfg(unix)]
pub fn prepare_new_process_group(cmd: &mut Command) {
    use std::os::unix::process::CommandExt;
    cmd.process_group(0);
}

#[cfg(not(unix))]
pub fn prepare_new_process_group(_cmd: &mut Command) {}

#[cfg(windows)]
fn new_kill_on_close_job() -> Option<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    // SAFETY: a non-null handle is uniquely owned and automatically
    // closed if configuring the job fails. The job is not inheritable.
    let raw = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
    if raw.is_null() {
        return None;
    }
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    set_job_limits(&job, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).then_some(job)
}

#[cfg(windows)]
fn set_job_limits(job: &std::os::windows::io::OwnedHandle, flags: u32) -> bool {
    use std::os::windows::io::AsRawHandle;
    let mut info = JobObjectExtendedLimitInformation::default();
    info.basic.limit_flags = flags;
    // SAFETY: the information class, repr(C) buffer and size agree.
    let ok = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
            std::ptr::from_mut(&mut info).cast(),
            std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
        )
    };
    ok != 0
}

#[cfg(windows)]
fn host_job() -> Option<&'static std::os::windows::io::OwnedHandle> {
    use std::{os::windows::io::OwnedHandle, sync::OnceLock};
    static JOB: OnceLock<Option<OwnedHandle>> = OnceLock::new();
    JOB.get_or_init(new_kill_on_close_job).as_ref()
}

#[cfg(windows)]
fn assign_job(child: &Child, job: &std::os::windows::io::OwnedHandle) -> bool {
    use std::os::windows::io::AsRawHandle;
    // SAFETY: both handles are live for this call. A restrictive outer
    // job may reject assignment, in which case we retain explicit tree kill.
    unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) != 0 }
}

/// Keep the direct child and its private job together. Descendants can
/// inherit the parent's pipes and keep them open even after the parent exits.
pub(crate) struct ProcessTree {
    pub(crate) child: Child,
    #[cfg(windows)]
    job: Option<std::os::windows::io::OwnedHandle>,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    owns_group: bool,
}

impl ProcessTree {
    pub(crate) fn private(child: Child) -> Self {
        #[cfg(windows)]
        {
            let job = new_kill_on_close_job().filter(|job| assign_job(&child, job));
            if job.is_none() {
                assign_kill_on_close_job(&child);
            }
            Self { child, job }
        }
        #[cfg(not(windows))]
        Self::shared(child)
    }

    #[cfg(any(feature = "full", not(windows)))]
    pub(super) fn shared(child: Child) -> Self {
        Self {
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            owns_group: unix_group::is_leader(&child),
            child,
            #[cfg(windows)]
            job: None,
        }
    }

    pub(crate) fn poll_exited(&mut self) -> std::io::Result<bool> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if self.owns_group {
            if let Some(exited) = unix_group::peek_exit(&self.child) {
                return Ok(exited);
            }
            // Falling back to try_wait can release the PID. Never signal
            // a process group by that number again.
            self.owns_group = false;
        }
        self.child.try_wait().map(|status| status.is_some())
    }

    pub(crate) fn stop(&mut self) -> std::io::Result<()> {
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            drop(job);
            return Ok(());
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            if std::mem::take(&mut self.owns_group) && unix_group::stop(&self.child) {
                return Ok(());
            }
            // An unsupported waitid, a reaped child or an unowned process
            // group must never lead to a signal to a stale PID/PGID.
            if self.child.try_wait()?.is_none() {
                self.child.kill()?;
            }
            Ok(())
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        kill_process_tree(&mut self.child)
    }

    /// A normally completed foreground command can deliberately launch an
    /// independent service. Release it only after draining the output pipes.
    pub(super) fn finish(self) {
        #[cfg(windows)]
        if let Some(job) = self.job {
            if !set_job_limits(&job, 0) {
                eprintln!(
                    "[CodePapr] Failed to release command job: {}",
                    std::io::Error::last_os_error()
                );
            }
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod unix_group {
    use super::{Child, Duration, Instant};

    pub(super) fn is_leader(child: &Child) -> bool {
        let pid = child.id() as libc::pid_t;
        // SAFETY: getpgid only queries the kernel's process table.
        pid > 1 && unsafe { libc::getpgid(pid) == pid }
    }

    /// WNOWAIT keeps the group leader's PID reserved while descendant
    /// processes may still hold the output pipes. None means unverified.
    pub(super) fn peek_exit(child: &Child) -> Option<bool> {
        let pid = child.id() as libc::pid_t;
        let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
        // SAFETY: waitid receives writable storage for exactly one siginfo_t.
        // A zero si_pid means WNOHANG found no exit to report.
        let rc = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                info.as_mut_ptr(),
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if rc != 0 {
            return None;
        }
        match unsafe { info.assume_init().si_pid() } {
            0 => Some(false),
            exited if exited == pid => Some(true),
            _ => None,
        }
    }

    pub(super) fn stop(child: &Child) -> bool {
        let signal = |signal| {
            // SAFETY: the unreaped direct child owns the group and the
            // verified positive PID cannot be recycled between signals.
            is_leader(child)
                && peek_exit(child).is_some()
                && unsafe { libc::kill(-(child.id() as libc::pid_t), signal) == 0 }
        };
        if !signal(libc::SIGTERM) {
            return false;
        }
        let deadline = Instant::now() + crate::shared::child_reap_timeout();
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
            match peek_exit(child) {
                Some(false) => continue,
                Some(true) => break,
                None => return false,
            }
        }
        // The wrapper can exit promptly while a child ignores SIGTERM.
        signal(libc::SIGKILL)
    }
}

#[cfg(windows)]
pub(crate) fn assign_kill_on_close_job(child: &Child) {
    if let Some(job) = host_job() {
        assign_job(child, job);
    }
}

#[cfg(windows)]
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
#[cfg(windows)]
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;

#[cfg(windows)]
#[repr(C)]
#[derive(Default)]
struct JobObjectBasicLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}

#[cfg(windows)]
#[repr(C)]
#[derive(Default)]
struct IoCounters {
    _a: u64,
    _b: u64,
    _c: u64,
    _d: u64,
    _e: u64,
    _f: u64,
}

#[cfg(windows)]
#[repr(C)]
#[derive(Default)]
struct JobObjectExtendedLimitInformation {
    basic: JobObjectBasicLimitInformation,
    io: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(
        lp_job_attributes: *mut core::ffi::c_void,
        lp_name: *const u16,
    ) -> *mut core::ffi::c_void;
    fn SetInformationJobObject(
        h_job: *mut core::ffi::c_void,
        info_class: i32,
        lp_info: *mut core::ffi::c_void,
        cb_info: u32,
    ) -> i32;
    fn AssignProcessToJobObject(
        h_job: *mut core::ffi::c_void,
        h_process: *mut core::ffi::c_void,
    ) -> i32;
}

/// Linux：父进程死后杀子进程，避免宿主崩溃留下占端口的孤儿。
#[cfg(target_os = "linux")]
pub fn prepare_parent_death_signal(cmd: &mut Command) {
    use std::os::unix::process::CommandExt;
    unsafe {
        cmd.pre_exec(|| {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0);
            Ok(())
        });
    }
}

#[cfg(not(target_os = "linux"))]
pub fn prepare_parent_death_signal(_cmd: &mut Command) {}

/// 杀进程组（无 Child 句柄版）：按 pid 对整组先 SIGTERM 再 SIGKILL。
/// 适用于只有 pid 的场景（如 CDP 浏览器主进程）。同样先 getpgid 确认
/// 该 pid 是自身进程组组长，绝不用 `kill(-pid)` 误杀调用方所在组；
/// 非组长则退回只杀该进程自身。
#[cfg(unix)]
pub fn kill_process_group_by_pid(pid: u32) {
    let pid = pid as libc::pid_t;
    if pid <= 1 {
        return;
    }
    let group_leader = unsafe { libc::getpgid(pid) };
    if group_leader < 0 {
        return;
    }
    let target: libc::pid_t = if group_leader == pid { -pid } else { pid };

    let _ = unsafe { libc::kill(target, libc::SIGTERM) };
    let deadline = Instant::now() + crate::shared::child_reap_timeout();
    loop {
        if unsafe { libc::kill(pid, 0) } != 0 {
            break;
        }
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = unsafe { libc::kill(target, libc::SIGKILL) };
}

/// 杀进程树（仅 pid 版，Windows）：`taskkill /T /F` 递归杀整棵树，
/// 而不是只杀主进程。
#[cfg(windows)]
pub fn kill_process_group_by_pid(pid: u32) {
    let _ = background_command("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

/// 有界等待子进程退出：`child.wait()` 在进程处于 D 状态（不可中断）时可能无限
/// 阻塞。应用关闭/退出路径绝不能被清理调用卡住，否则进程残留在后台并触发
/// macOS「正在后台运行」通知。到截止时间仍未退出则放弃等待（进程已 SIGKILL，
/// 僵尸会被 init 收养回收）。
pub fn wait_for_child_exit(child: &mut Child, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => {
                if Instant::now() >= deadline {
                    return;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return,
        }
    }
}

/// 杀掉子进程及其全部后代，并等待其退出。
///
/// Unix：先对进程组发 SIGTERM，给进程优雅退出的机会（后端服务可借此落日志、
/// 刷 WAL，也便于事后勘验「是谁停的」）；默认 3 秒内未退出再 SIGKILL（宿主
/// 退出路径见 `child_reap_timeout`，缩短以免卡住 `process::exit`）。子进程由
/// `prepare_new_process_group` 以独立进程组启动，pid == pgid，用
/// `kill(-pid, SIG)` 作用于整组。防御性地先用 getpgid 确认组确实归子进程
/// 所有（绝不误杀自身所在进程组），否则退回只对子进程本身发信号。
/// Windows：`taskkill /T /F` 递归杀进程树，失败时退回只杀子进程。
pub fn kill_process_tree(child: &mut Child) -> std::io::Result<()> {
    if child.try_wait()?.is_some() {
        return Ok(());
    }
    #[cfg(unix)]
    {
        let pid = child.id() as libc::pid_t;
        // SAFETY: `pid` is the child's own process id (a valid pgid/pgid
        // argument per POSIX; `getpgid` accepts any pid, including 0, and
        // negative values are handled via the `kill(-pid)` form below).
        let group_leader = unsafe { libc::getpgid(pid) };
        let target: libc::pid_t = if group_leader == pid {
            // SAFETY: `-pid` is a valid negative pid signalling the whole
            // process group; verified above that `pid` is its own group
            // leader, so we can never kill our own group.
            -pid
        } else {
            pid
        };

        let _ = unsafe { libc::kill(target, libc::SIGTERM) };
        let deadline = Instant::now() + crate::shared::child_reap_timeout();
        loop {
            match child.try_wait() {
                Ok(Some(_)) => return Ok(()),
                Ok(None) => {
                    if Instant::now() >= deadline {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(_) => break,
            }
        }

        if unsafe { libc::kill(target, libc::SIGKILL) } == 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        // ESRCH：进程组已不存在（子进程及后代均已退出）
        if err.raw_os_error() == Some(libc::ESRCH) {
            return Ok(());
        }
        return Err(err);
    }
    #[cfg(windows)]
    {
        let pid = child.id().to_string();
        let killed = background_command("taskkill")
            .args(["/PID", &pid, "/T", "/F"])
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false);
        if killed {
            return Ok(());
        }
        child.kill()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_child_in_the_callers_group_is_never_a_group_target() {
        let child = Command::new("sleep").arg("3").spawn().unwrap();
        let mut process = ProcessTree::private(child);
        assert!(!process.owns_group);
        process.stop().unwrap();
        assert!(!process.child.wait().unwrap().success());
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn polling_preserves_the_leader_until_reaped_then_disables_group_signals() {
        let mut cmd = Command::new("cat");
        cmd.stdin(Stdio::piped()).stdout(Stdio::null());
        prepare_new_process_group(&mut cmd);
        let mut process = ProcessTree::private(cmd.spawn().unwrap());
        assert!(process.owns_group);
        assert!(!process.poll_exited().unwrap());
        drop(process.child.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(2);
        while !process.poll_exited().unwrap() {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(unix_group::peek_exit(&process.child), Some(true));
        assert!(process.child.wait().unwrap().success());
        assert_eq!(unix_group::peek_exit(&process.child), None);
        assert!(process.poll_exited().unwrap());
        assert!(!process.owns_group);
        process.stop().unwrap();
    }

    #[test]
    fn kill_process_tree_reaps_sleep_child() {
        let mut cmd = Command::new("sleep");
        cmd.arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        prepare_new_process_group(&mut cmd);
        let mut child = cmd.spawn().expect("spawn sleep");
        let started = Instant::now();
        kill_process_tree(&mut child).expect("kill process tree");
        wait_for_child_exit(&mut child, Duration::from_millis(500));
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "reaping sleep must not wait the full graceful timeout"
        );
        assert!(
            matches!(child.try_wait(), Ok(Some(_))),
            "sleep child must be reaped"
        );
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::{
        assign_kill_on_close_job, background_command, host_job, kill_process_tree,
        wait_for_child_exit,
    };
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Stdio;
    use std::time::Duration;

    const PROBE_ENV: &str = "CODEPAPR_TEST_CONSOLE_VISIBILITY";

    #[test]
    fn managed_children_share_a_job_and_stop_independently() {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn IsProcessInJob(process: *mut c_void, job: *mut c_void, member: *mut i32) -> i32;
        }
        let job = host_job().expect("host job").as_raw_handle();
        let spawn = || {
            let child = background_command("cmd")
                .args(["/D", "/Q"])
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            assign_kill_on_close_job(&child);
            let mut member = 0;
            // SAFETY: the child and job remain alive, and member is writable.
            let ok = unsafe { IsProcessInJob(child.as_raw_handle(), job, &mut member) };
            assert_ne!(ok, 0);
            assert_ne!(member, 0, "child should belong to the host job");
            child
        };
        let mut first = spawn();
        let mut second = spawn();
        kill_process_tree(&mut first).unwrap();
        wait_for_child_exit(&mut first, Duration::from_secs(2));
        assert!(first.try_wait().unwrap().is_some());
        assert!(second.try_wait().unwrap().is_none());
        drop(second.stdin.take());
        wait_for_child_exit(&mut second, Duration::from_secs(2));
        assert!(second.try_wait().unwrap().is_some());
    }

    #[test]
    fn background_command_keeps_the_console_hidden_and_captures_output() {
        let output = background_command(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "shell::process_tree::windows_tests::console_visibility_probe",
                "--nocapture",
            ])
            .env(PROBE_ENV, "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{stdout}\n{stderr}");
        assert!(stdout.contains("console probe stdout"), "{stdout}");
        assert!(stderr.contains("console probe stderr"), "{stderr}");
    }

    #[test]
    fn console_visibility_probe() {
        if std::env::var_os(PROBE_ENV).is_none() {
            return;
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetConsoleWindow() -> *mut c_void;
        }
        #[link(name = "user32")]
        unsafe extern "system" {
            fn IsWindowVisible(window: *mut c_void) -> i32;
        }
        // SAFETY: GetConsoleWindow returns a null pointer or a valid HWND.
        let window = unsafe { GetConsoleWindow() };
        assert!(window.is_null() || unsafe { IsWindowVisible(window) } == 0);
        println!("console probe stdout");
        eprintln!("console probe stderr");
    }
}
