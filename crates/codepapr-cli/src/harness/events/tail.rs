use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};

/// A previous process may have stopped before its final newline. Never
/// promote a torn tail to a complete line, or truncate previous output.
pub(super) fn finish_last_record(file: &mut File) -> io::Result<()> {
    const LIMIT: usize = 32 * 1024 * 1024;
    let length = file.metadata()?.len();
    if length == 0 {
        return Ok(());
    }
    let maximum = length.min((LIMIT + 1) as u64) as usize;
    // Complete files only need a one-byte read. For an unterminated line,
    // grow the suffix until it contains the beginning of the last record.
    let mut bytes = vec![0u8; 1];
    loop {
        file.seek(SeekFrom::Start(length - bytes.len() as u64))?;
        file.read_exact(&mut bytes)?;
        let tail = match bytes.iter().rposition(|&byte| byte == b'\n') {
            Some(i) if i + 1 == bytes.len() => return Ok(()),
            Some(i) => &bytes[i + 1..],
            None if bytes.len() > LIMIT => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Unterminated trace record exceeds 32 MiB. Use a new --events-jsonl file.",
                ))
            }
            None if bytes.len() == maximum => bytes.as_slice(),
            None => {
                bytes.resize((bytes.len() * 2).max(8192).min(maximum), 0);
                continue;
            }
        };
        if !std::str::from_utf8(tail)
            .is_ok_and(|line| serde_json::from_str::<serde::de::IgnoredAny>(line).is_ok())
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Incomplete or invalid final trace record. Use a new --events-jsonl file.",
            ));
        }
        if file.metadata()?.len() != length {
            return Err(io::Error::other(
                "Trace changed while opening. Retry or use a new --events-jsonl file.",
            ));
        }
        return file.write_all(b"\n");
    }
}

#[cfg(test)]
mod tests {
    use super::super::EventWriter;
    use serde_json::{json, Value};
    use std::io;

    #[test]
    fn interrupted_trace_does_not_silently_poison_the_next_run() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("run.jsonl");
        for tail in [
            b"{\"v\":1}\n{\"type\":\"tool.end\"".as_slice(),
            b"{\"type\":\"\xe6\x96",
            b"{\"type\":\"\xff\"}",
        ] {
            std::fs::write(&path, tail).unwrap();
            let Err(error) = EventWriter::new(&path, "again".into()) else {
                panic!("must not append to a damaged JSON line");
            };
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            assert!(error.to_string().contains("--events-jsonl"));
            assert_eq!(std::fs::read(&path).unwrap(), tail);
        }
    }

    #[test]
    fn accepts_complete_large_trace_rows_with_and_without_newline() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("run.jsonl");
        let row = json!({"type":"tool.start", "arguments":"输入".repeat(200_000)});
        for suffix in ["", "\n", "\r\n"] {
            let original = format!("{{\"v\":1}}\n{row}{suffix}");
            std::fs::write(&path, &original).unwrap();
            EventWriter::new(&path, "again".into())
                .unwrap()
                .run_end("completed", None);
            let saved = std::fs::read_to_string(&path).unwrap();
            assert!(saved.starts_with(&original));
            let rows: Vec<Value> = saved
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            assert_eq!(rows.len(), 3);
            assert_eq!(rows[1], row);
            assert_eq!(rows[2]["type"], "run.end");
        }
    }
}
