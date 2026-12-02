use codepapr_core::shell::process_tree::background_command;
use std::{
    collections::VecDeque,
    io::{BufRead, BufReader},
    net::{Ipv4Addr, SocketAddrV4},
    path::{Path, PathBuf},
    process::{Child, ChildStderr, ChildStdout, Command, ExitStatus, Stdio},
    sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}},
    time::{Duration, Instant},
};

use reqwest::blocking::Client;
use tauri::{AppHandle, Emitter};

const HEALTH_CHECK_TIMEOUT_SECS: u64 = 90;
const HEALTH_CHECK_INTERVAL_MS: u64 = 500;
const LOG_BUFFER_MAX_LINES: usize = 1000;

pub(crate) struct GptSovitsServer {
    process: Arc<ServerProcess>,
    python_path: Option<String>,
    api_path: PathBuf,
    address: Option<SocketAddrV4>,
    gpu_backend: Option<&'static str>,
    running: bool,
    log_buffer: Arc<Mutex<VecDeque<String>>>,
    /// The model version the server reported from its startup log
    /// ("v1", "v2", "v3", "v4"). Empty until parsed from logs.
    model_version: String,
    /// Whether the server is running in half precision mode.
    half_precision: bool,
}

/// The pending start and the ready server share this process slot. Stop can
/// cancel the spawn or take the child even while startup is waiting for HTTP.
#[derive(Default)]
pub(super) struct ServerProcess {
    cancelled: AtomicBool,
    child: Mutex<Option<Child>>,
}

impl ServerProcess {
    pub(super) fn check_active(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err("TTS server startup was cancelled".to_string());
        }
        Ok(())
    }

    fn launch(&self, cmd: &mut Command) -> Result<(Option<ChildStdout>, Option<ChildStderr>), String> {
        let mut slot = self.child.lock().map_err(|_| "Could not lock the TTS server process")?;
        self.check_active()?;
        if slot.is_some() {
            return Err("TTS server is already running".to_string());
        }
        let mut child = cmd.spawn()
            .map_err(|e| format!("Failed to start GPT-SoVITS server: {e}"))?;
        let output = (child.stdout.take(), child.stderr.take());
        *slot = Some(child);
        Ok(output)
    }

    pub(super) fn cancel(&self) -> Result<(), String> {
        self.cancelled.store(true, Ordering::Release);
        self.stop_child()
    }

    fn stop_child(&self) -> Result<(), String> {
        let child = self.child.lock().map_err(|_| "Could not lock the TTS server process")?.take();
        if let Some(child) = child {
            reap_child(child);
        }
        Ok(())
    }

    fn try_wait(&self) -> Result<Option<ExitStatus>, String> {
        self.check_active()?;
        let mut child = self.child.lock().map_err(|_| "Could not lock the TTS server process")?;
        child.as_mut().ok_or("TTS server process has been stopped")?
            .try_wait()
            .map_err(|e| format!("Could not check the TTS server process: {e}"))
    }
}

/// Model version preference for server startup.
/// `"v4"` loads the v4 pretrained SoVITS + s1v3 GPT (default, recommended).
/// `"v1"` loads the legacy v1 pretrained models.
pub(crate) const MODEL_VERSION_V4: &str = "v4";
#[allow(dead_code)]
pub(crate) const MODEL_VERSION_V1: &str = "v1";

impl GptSovitsServer {
    pub(super) fn new(api_path: PathBuf, process: Arc<ServerProcess>) -> Self {
        Self {
            process,
            python_path: None,
            api_path,
            address: None,
            gpu_backend: None,
            running: false,
            log_buffer: Arc::new(Mutex::new(VecDeque::new())),
            model_version: String::new(),
            half_precision: false,
        }
    }

    pub(crate) fn model_version(&self) -> &str {
        &self.model_version
    }

    pub(crate) fn half_precision(&self) -> bool {
        self.half_precision
    }

    pub(crate) fn address(&self) -> Option<SocketAddrV4> {
        self.address
    }

    pub(super) fn default_v4_model_path(&self) -> PathBuf {
        self.api_path.join("GPT_SoVITS/pretrained_models/gsv-v4-pretrained/s2Gv4.pth")
    }

    pub(crate) fn gpu_backend(&self) -> Option<&'static str> {
        self.gpu_backend
    }

    pub(crate) fn start(&mut self, app_handle: Option<AppHandle>, device: &str, model_version: &str) -> Result<SocketAddrV4, String> {
        self.process.check_active()?;

        let python = self.detect_python()?;
        self.python_path = Some(python.clone());

        if !self.api_path.join("api.py").is_file() {
            return Err(format!(
                "api.py not found at {}. Please ensure GPT-SoVITS is installed.",
                self.api_path.display()
            ));
        }

        let mut cmd = background_command(&python);
        cmd.arg("api.py")
            .arg("-p")
            // Uvicorn binds port 0 directly, so the OS reserves the port for this child.
            .arg("0")
            .arg("-a")
            // 只绑回环地址：所有客户端调用都走 127.0.0.1，绑 0.0.0.0 会把
            // GPT-SoVITS API（含 /set_model 等接受文件路径的端点）暴露给局域网。
            .arg("127.0.0.1")
            .arg("-d")
            .arg(device)
            .current_dir(&self.api_path)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        // Load pretrained models based on the requested version.
        if model_version == MODEL_VERSION_V4 {
            let sovits_v4 = self.api_path.join("GPT_SoVITS/pretrained_models/gsv-v4-pretrained/s2Gv4.pth");
            if sovits_v4.exists() {
                cmd.arg("-s").arg(&sovits_v4);
            }
            let gpt_v3 = self.api_path.join("GPT_SoVITS/pretrained_models/s1v3.ckpt");
            if gpt_v3.exists() {
                cmd.arg("-g").arg(&gpt_v3);
            }
        } else {
            // v1: use the legacy pretrained models.
            let sovits_v1 = self.api_path.join("GPT_SoVITS/pretrained_models/s2G488k.pth");
            if sovits_v1.exists() {
                cmd.arg("-s").arg(&sovits_v1);
            }
            let gpt_v1 = self.api_path.join("GPT_SoVITS/pretrained_models/s1bert25hz-2kh-longer-epoch=68e-step=50232.ckpt");
            if gpt_v1.exists() {
                cmd.arg("-g").arg(&gpt_v1);
            }
        }

        // HuBERT and SoVITS convolutions can take minutes in half precision
        // on CPUs without native FP16 support.
        cmd.arg(if device == "cpu" { "-fp" } else { "-hp" });
        #[cfg(windows)]
        if device == "cuda" {
            let venv = self.api_path.join(super::installer::VENV_DIR_NAME);
            super::cuda::configure_python(&mut cmd, &venv);
        }

        // 每次启动随机生成控制令牌并注入 api.py：/control 端点（restart/exit）
        // 无令牌即禁用，防止其他本机进程随意重启/杀掉 TTS 服务（本地 DoS）。
        // Rust 侧自身不调用 /control（重启/退出由父进程管理），令牌无需留存。
        let mut token_bytes = [0u8; 32];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut token_bytes);
        let control_token: String = token_bytes.iter().map(|b| format!("{b:02x}")).collect();
        cmd.env("CODEPAPR_CONTROL_TOKEN", control_token);

        // Windows otherwise uses the local code page for piped output.
        cmd.env("PYTHONIOENCODING", "utf-8")
            .env("PYTHONUNBUFFERED", "1")
            .env("PYTHONFAULTHANDLER", "1");
        // Enable MPS fallback for ops not supported on MPS.
        cmd.env("PYTORCH_ENABLE_MPS_FALLBACK", "1");
        // Suppress tokenizers parallelism warning.
        cmd.env("TOKENIZERS_PARALLELISM", "false");

        codepapr_core::shell::process_tree::prepare_new_process_group(&mut cmd);
        codepapr_core::shell::process_tree::prepare_parent_death_signal(&mut cmd);

        // Set LD_LIBRARY_PATH for ffmpeg shared libs if available.
        for lib_dir in &[
            "/opt/homebrew/opt/ffmpeg@6/lib",
            "/opt/homebrew/opt/ffmpeg@7/lib",
            "/opt/homebrew/opt/ffmpeg@5/lib",
        ] {
            if std::path::Path::new(lib_dir).exists() {
                cmd.env("DYLD_LIBRARY_PATH", lib_dir);
                break;
            }
        }

        let (stdout, stderr) = self.process.launch(&mut cmd)?;

        // Reset log buffer for the new process.
        if let Ok(mut buf) = self.log_buffer.lock() {
            buf.clear();
            buf.reserve(LOG_BUFFER_MAX_LINES);
        }

        // Spawn reader threads that pump stdout & stderr into a shared buffer
        // and emit each line as a `tts-server-log` event.
        if let Some(stdout) = stdout {
            spawn_log_reader(stdout, "stdout", self.log_buffer.clone(), app_handle.clone());
        }
        if let Some(stderr) = stderr {
            spawn_log_reader(stderr, "stderr", self.log_buffer.clone(), app_handle.clone());
        }

        let address = self.wait_healthy(HEALTH_CHECK_TIMEOUT_SECS)?;
        self.address = Some(address);
        self.gpu_backend = match device {
            "cuda" => Some("CUDA"),
            "mps" => Some("MPS"),
            _ => None,
        };
        self.running = true;

        // Parse startup logs for model version and precision mode.
        // GPT-SoVITS logs lines like "INFO:     模型版本: v4" and "INFO:     半精: True".
        self.parse_startup_info();

        Ok(address)
    }

    pub(crate) fn stop(&mut self) -> Result<(), String> {
        self.running = false;
        self.gpu_backend = None;
        self.address = None;
        self.python_path = None;
        self.process.stop_child()
    }

    #[allow(dead_code)]
    pub(crate) fn is_running(&self) -> bool {
        self.running
    }

    pub(crate) fn check_alive(&mut self) -> bool {
        let alive = matches!(self.process.try_wait(), Ok(None));
        if !alive {
            self.running = false;
        }
        alive
    }

    fn wait_healthy(&self, timeout_secs: u64) -> Result<SocketAddrV4, String> {
        // Never hit `/?text=` — that is the synthesis endpoint and empty
        // text still wakes the model. `/health` is a no-op on patched api.py;
        // unpatched FastAPI returns 404, which is still proof the HTTP
        // server accepted a connection.
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(2))
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))?;
        let deadline = Instant::now() + Duration::from_secs(timeout_secs);
        let mut address = None;
        let mut last_err = "Uvicorn did not report a loopback listening address".to_string();

        while Instant::now() < deadline {
            if let Some(status) = self.process.try_wait()? {
                // Give reader threads a moment to flush remaining output.
                std::thread::sleep(Duration::from_millis(300));
                let captured = self.captured_logs();
                let trimmed = captured.trim();
                if trimmed.is_empty() {
                    return Err(format!("TTS server exited ({status}) without producing any output."));
                }
                return Err(format!(
                    "TTS server exited ({status}). Output:\n────\n{trimmed}\n────"
                ));
            }

            if address.is_none() {
                address = self.log_buffer.lock().ok().and_then(|buf| {
                    buf.iter().rev().find_map(|line| reported_api_address(line))
                });
            }
            if let Some(address) = address {
                match client.get(format!("http://{address}/health")).send() {
                    Ok(_) => {
                        self.process.check_active()?;
                        return Ok(address);
                    }
                    Err(e) => last_err = e.to_string(),
                }
            }

            std::thread::sleep(Duration::from_millis(HEALTH_CHECK_INTERVAL_MS));
        }

        // Timeout — surface whatever the server logged.
        let captured = self.captured_logs();
        let captured_trimmed = captured.trim();
        if !captured_trimmed.is_empty() {
            return Err(format!(
                "Server did not become healthy within {timeout_secs}s.\n\
                 Last health check error: {last_err}\n\
                 Server output:\n────\n{captured_trimmed}\n────"
            ));
        }
        Err(format!(
            "Server did not become healthy within {timeout_secs}s. Last error: {last_err}"
        ))
    }

    /// Parse the startup log to extract model version and precision mode.
    /// Called after `wait_healthy` succeeds.
    fn parse_startup_info(&mut self) {
        let logs = self.captured_logs();
        for line in logs.lines() {
            let trimmed = line.trim();
            // Match "模型版本: v4" or "模型版本: v1"
            if trimmed.contains("模型版本:") {
                if let Some(pos) = trimmed.rfind(':') {
                    let ver = trimmed[pos + 1..].trim().to_lowercase();
                    if !ver.is_empty() {
                        self.model_version = ver;
                    }
                }
            }
            // Match "半精: True" or "半精: False"
            if trimmed.contains("半精:") {
                if trimmed.contains("true") || trimmed.contains("True") {
                    self.half_precision = true;
                } else {
                    self.half_precision = false;
                }
            }
        }
    }

    fn captured_logs(&self) -> String {
        self.log_buffer
            .lock()
            .map(|buf| {
                let mut s = String::with_capacity(buf.len() * 128);
                for line in buf.iter() {
                    s.push_str(line);
                    s.push('\n');
                }
                s
            })
            .unwrap_or_default()
    }

    /// Returns the last `max_lines` lines from the server log buffer.
    /// Used by error messages elsewhere in the module to surface the real
    /// Python traceback alongside whatever generic transport error reqwest
    /// reports.
    pub(crate) fn recent_log_excerpt(&self, max_lines: usize) -> String {
        let buf = match self.log_buffer.lock() {
            Ok(g) => {
                let start = g.len().saturating_sub(max_lines);
                let range = g.range(start..);
                let mut s = String::new();
                for line in range {
                    s.push_str(line);
                    s.push('\n');
                }
                s
            }
            Err(_) => return String::new(),
        };
        buf
    }

    fn detect_python(&self) -> Result<String, String> {
        // 1) Prefer venv python created by the installer (if it's compatible).
        let venv_candidates = if cfg!(target_os = "windows") {
            vec![
                self.api_path.join(".codepapr_venv").join("Scripts").join("python.exe"),
            ]
        } else {
            vec![
                self.api_path.join(".codepapr_venv").join("bin").join("python3"),
                self.api_path.join(".codepapr_venv").join("bin").join("python"),
            ]
        };
        for path in &venv_candidates {
            if crate::tts::installer::venv_python_is_compatible(path) {
                return Ok(path.to_string_lossy().to_string());
            }
        }

        // 2) Fall back to system Python — but use the same strict version check
        //    as the installer (Python 3.10+ required) to avoid using Apple's 3.9.
        let candidates = crate::tts::installer::collect_python_candidates();
        for path in &candidates {
            if let Some((major, minor, exe)) = crate::tts::installer::probe_python_version(path) {
                let ok = major > 3 || (major == 3 && minor >= 10);
                if ok {
                    return Ok(exe);
                }
            }
        }

        Err("No compatible Python (3.10+) found. Please reinstall GPT-SoVITS via the installer.".to_string())
    }
}

impl Drop for GptSovitsServer {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

fn reap_child(mut child: Child) {
    // try_wait reaps a finished child. Avoid sending signals to an old PID.
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    let _ = codepapr_core::shell::process_tree::kill_process_tree(&mut child);
    codepapr_core::shell::process_tree::wait_for_child_exit(
        &mut child,
        codepapr_core::shared::child_reap_timeout(),
    );
    if !matches!(child.try_wait(), Ok(Some(_))) {
        let _ = child.kill();
        if !codepapr_core::shared::is_fast_child_reap() {
            std::thread::spawn(move || { let _ = child.wait(); });
        }
    }
}

fn reported_api_address(line: &str) -> Option<SocketAddrV4> {
    // Uvicorn announces the actual port after binding, including when -p 0 was passed.
    let line = line.strip_prefix("[stderr] INFO:")?.trim_start();
    let address: SocketAddrV4 = line
        .strip_prefix("Uvicorn running on http://")?
        .split_whitespace()
        .next()?
        .parse()
        .ok()?;
    (address.ip() == &Ipv4Addr::LOCALHOST && address.port() != 0).then_some(address)
}

/// Pick the best PyTorch device argument for this platform.
///
/// Use a GPU backend when the installed PyTorch can execute an operation on it.
pub(crate) fn recommended_device(_api_path: &Path) -> &'static str {
    #[cfg(target_os = "macos")]
    {
        let venv = _api_path.join(super::installer::VENV_DIR_NAME);
        let python = super::installer::venv_python_path(&venv);
        let mps_works = background_command(python)
            .args(["-c", "import torch; x = torch.ones(1, device='mps', dtype=torch.float16); (x + 1).item()"])
            .env_remove("PYTORCH_ENABLE_MPS_FALLBACK")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success());
        if mps_works {
            return "mps";
        }
    }
    #[cfg(windows)]
    {
        let venv = _api_path.join(super::installer::VENV_DIR_NAME);
        let python = super::installer::venv_python_path(&venv);
        if super::cuda::is_usable(&python, &venv) {
            return "cuda";
        }
    }
    "cpu"
}

#[derive(serde::Serialize, Clone)]
struct ServerLogPayload {
    stream: &'static str,
    line: String,
}

fn spawn_log_reader<R: std::io::Read + Send + 'static>(
    pipe: R,
    stream_name: &'static str,
    buffer: Arc<Mutex<VecDeque<String>>>,
    app_handle: Option<AppHandle>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let reader = BufReader::new(pipe);
        for bytes in reader.split(b'\n').map_while(Result::ok) {
            let line = String::from_utf8_lossy(bytes.strip_suffix(b"\r").unwrap_or(&bytes));
            // Skip internal PyTorch/model noise that isn't useful during normal operation.
            if line.is_empty() { continue; }
            if line.contains("Removing weight norm") { continue; }
            if line.contains("All keys matched successfully") { continue; }
            if line.contains("pkg_resources is deprecated") { continue; }

            if let Ok(mut buf) = buffer.lock() {
                let cur_len = buf.len();
                if cur_len >= LOG_BUFFER_MAX_LINES {
                    let trim_to = LOG_BUFFER_MAX_LINES / 2;
                    buf.drain(..cur_len.saturating_sub(trim_to));
                }
                buf.push_back(format!("[{stream_name}] {line}"));
            }
            if let Some(ref app) = app_handle {
                let _ = app.emit(
                    "tts-server-log",
                    ServerLogPayload { stream: stream_name, line: line.into_owned() },
                );
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_reaps_pending_child_and_invalidates_only_its_own_start() {
        use crate::tts::TtsServerState;
        use std::{io::Read, sync::mpsc};

        let mut state = TtsServerState::default();
        let pending = state.begin().unwrap();
        assert!(state.begin().is_err());
        let mut command = background_command(std::env::current_exe().unwrap());
        command.args(["--exact", "tts::server::tests::controlled_tts_child", "--ignored"])
            .stdout(Stdio::piped());
        codepapr_core::shell::process_tree::prepare_new_process_group(&mut command);
        let (stdout, _) = pending.launch(&mut command).unwrap();
        let mut stdout = stdout.unwrap();
        let (done, observed) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = done.send(stdout.read_to_end(&mut Vec::new()));
        });

        assert!(state.stop().unwrap());
        assert!(!state.stop().unwrap());
        assert!(observed.recv_timeout(Duration::from_secs(4)).unwrap().is_ok());
        let successor = state.begin().unwrap();
        assert!(!state.is_current(&pending));
        assert!(pending.launch(&mut command).is_err());
        assert!(state.is_current(&successor));
        assert!(successor.check_active().is_ok());
    }

    #[test]
    #[ignore = "helper subprocess for stop_reaps_pending_child_and_invalidates_only_its_own_start"]
    fn controlled_tts_child() {
        std::thread::sleep(Duration::from_secs(15));
    }

    #[test]
    fn reads_only_a_bound_loopback_address_from_uvicorn() {
        assert_eq!(
            reported_api_address("[stderr] INFO:     Uvicorn running on http://127.0.0.1:54321 (Press CTRL+C to quit)"),
            Some(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 54321)),
        );
        for line in [
            "[stderr] INFO:     Application startup complete.",
            "[stderr] INFO:     Uvicorn running on http://127.0.0.1:0 (Press CTRL+C to quit)",
            "[stderr] INFO:     Uvicorn running on http://0.0.0.0:54321 (Press CTRL+C to quit)",
            "[stderr] INFO:     Uvicorn running on http://127.0.0.1:99999 (Press CTRL+C to quit)",
        ] {
            assert_eq!(reported_api_address(line), None);
        }
    }

    #[test]
    fn invalid_log_bytes_do_not_hide_the_traceback() {
        let buffer = Arc::new(Mutex::new(VecDeque::new()));
        let pipe = &b"Startup \xff message\r\nTraceback: invalid checkpoint\n"[..];

        spawn_log_reader(pipe, "stderr", Arc::clone(&buffer), None)
            .join()
            .unwrap();

        let logs = buffer.lock().unwrap();
        assert_eq!(logs[0], "[stderr] Startup \u{fffd} message");
        assert_eq!(logs[1], "[stderr] Traceback: invalid checkpoint");
    }
}
