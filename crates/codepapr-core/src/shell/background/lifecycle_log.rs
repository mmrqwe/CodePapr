//! Bounded diagnostics for process startup, stop requests and unexpected exits.
use super::GLOBAL_APP_WORKSPACE;
use crate::shared::paths::ensure_child_directory;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;

const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;
const MAX_MESSAGE_BYTES: usize = 8 * 1024;
const NAME: &str = "background-lifecycle.log";

pub(super) fn log_background_event(workspace: &str, mut message: String) {
    if workspace.is_empty() || workspace == GLOBAL_APP_WORKSPACE {
        return;
    }
    if message.len() > MAX_MESSAGE_BYTES {
        message.truncate(message.floor_char_boundary(MAX_MESSAGE_BYTES));
        message.push('…');
    }
    let line = format!("{} {message}\n", utc_timestamp());
    let _ = append(Path::new(workspace), line.as_bytes());
}

fn append(workspace: &Path, line: &[u8]) -> Result<(), String> {
    static WRITER: Mutex<()> = Mutex::new(());
    let _writer = crate::shared::lock(&WRITER);
    let project = ensure_child_directory(workspace, ".CodePapr")?;
    let logs = ensure_child_directory(&project, "logs")?;
    let path = logs.join(NAME);
    match fs::symlink_metadata(&path) {
        Ok(meta) if !meta.is_file() => return Ok(()),
        Ok(meta) if meta.len().saturating_add(line.len() as u64) > MAX_LOG_BYTES => {
            // Preserve an older, unbounded log separately on the first rotation.
            let archive = if meta.len() > MAX_LOG_BYTES {
                logs.join(format!(
                    "background-lifecycle-legacy-{}.log",
                    crate::shared::unique_id()
                ))
            } else {
                logs.join("background-lifecycle.previous.log")
            };
            fs::rename(&path, archive).map_err(|e| e.to_string())?;
        }
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err.to_string()),
        _ => {}
    }
    fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut file| file.write_all(line))
        .map_err(|e| e.to_string())
}

fn utc_timestamp() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs() as i64;
    let (h, m, s) = (secs % 86400 / 3600, secs % 3600 / 60, secs % 60);
    let days = secs / 86400;
    // days-since-epoch → 公历（Howard Hinnant 的 civil_from_days 算法）
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
    format!(
        "{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{:03}Z",
        now.subsec_millis()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers::TestWorkspace;

    #[test]
    fn late_logs_never_recreate_a_moved_workspace() {
        let ws = TestWorkspace::new("stale-log");
        let old = ws.file_path("old");
        fs::create_dir(&old).unwrap();
        append(&old, b"normal").unwrap();
        fs::rename(&old, ws.file_path("new")).unwrap();
        assert!(append(&old, b"late").is_err());
        assert!(!old.exists());
    }

    #[test]
    fn rotation_preserves_legacy_data_and_truncates_at_utf8_boundaries() {
        let ws = TestWorkspace::new("rotate-log");
        let logs = ws.file_path(".CodePapr/logs");
        fs::create_dir_all(&logs).unwrap();
        let path = logs.join(NAME);
        fs::File::create(&path)
            .unwrap()
            .set_len(MAX_LOG_BYTES + 1)
            .unwrap();
        log_background_event(&ws.workspace_arg(), "中".repeat(8192));
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.ends_with("…\n") && text.len() < MAX_MESSAGE_BYTES + 64);
        fs::File::create(&path)
            .unwrap()
            .set_len(MAX_LOG_BYTES)
            .unwrap();
        append(&ws.path, b"new").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(
            fs::metadata(logs.join("background-lifecycle.previous.log"))
                .unwrap()
                .len(),
            MAX_LOG_BYTES
        );
        assert!(fs::read_dir(logs)
            .unwrap()
            .any(|e| e.unwrap().metadata().unwrap().len() == MAX_LOG_BYTES + 1));
    }
}
