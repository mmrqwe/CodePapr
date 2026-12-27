use super::background::MAX_OUTPUT_BYTES;
use crate::workspace_fs::read;
use std::{
    collections::VecDeque,
    io::{BufRead, BufReader, Read},
    sync::{Arc, Mutex},
};

type OutputTail = Arc<Mutex<VecDeque<String>>>;
const MAX_LOG_LINE_BYTES: u64 = 4096;

const TRUNCATION: &str = "\n[... output truncated ...]\n";

fn decode_command_output(bytes: &[u8], clipped: bool) -> String {
    let decoded = if clipped {
        read::decode_text_prefix(bytes)
    } else {
        read::decode_text_bytes(bytes.to_vec())
    };
    decoded.unwrap_or_else(|_| String::from_utf8_lossy(bytes).into_owned())
}

// Discarded bytes can straddle GB18030 characters and UTF-16 surrogates.
// Advance the same decoder without retaining the middle of the log.
fn skip_encoded(mut input: &[u8], decoder: &mut encoding_rs::Decoder) {
    let mut scratch = [0u8; 8192];
    while !input.is_empty() {
        let (_, read, _, _) = decoder.decode_to_utf8(input, &mut scratch, false);
        input = &input[read..];
    }
}

fn decode_tail(tail: &[u8], state: Option<encoding_rs::Decoder>) -> String {
    if let Some(mut decoder) = state {
        let mut text = String::with_capacity(
            decoder
                .max_utf8_buffer_length(tail.len())
                .unwrap_or_default(),
        );
        let (_, read, _) = decoder.decode_to_string(tail, &mut text, true);
        if read == tail.len() {
            return text;
        }
    }
    // UTF-8 is self-synchronising. Skip at most one split leading character.
    let skip = tail
        .iter()
        .take(3)
        .take_while(|byte| **byte & 0xc0 == 0x80)
        .count();
    if let Ok(text) = std::str::from_utf8(&tail[skip..]) {
        return text.to_owned();
    }
    decode_command_output(tail, false)
}

/// Drain to EOF even after the limit. The last lines often contain the only
/// failure diagnostic. A standalone marker keeps clipped JSON from parsing.
pub(crate) fn drain_capped_output(mut reader: impl Read) -> String {
    const HEAD: usize = MAX_OUTPUT_BYTES / 2;
    const TAIL: usize = MAX_OUTPUT_BYTES - HEAD;
    let mut prefix = Vec::new();
    let _ = reader
        .by_ref()
        .take((MAX_OUTPUT_BYTES + 1) as u64)
        .read_to_end(&mut prefix);
    if prefix.len() <= MAX_OUTPUT_BYTES {
        return decode_command_output(&prefix, false);
    }
    let mut tail = VecDeque::from(prefix.split_off(HEAD));
    let (mut start, mut state) = match read::decode_prefix_with_state(&prefix) {
        Ok((text, decoder)) => (
            text,
            (decoder.encoding() != encoding_rs::UTF_8).then_some(decoder),
        ),
        Err(_) => (String::from_utf8_lossy(&prefix).into_owned(), None),
    };
    let mut chunk = [0u8; 8192];
    loop {
        let discard = tail.len() - TAIL;
        if let Some(decoder) = state.as_mut() {
            let (left, right) = tail.as_slices();
            skip_encoded(&left[..discard.min(left.len())], decoder);
            skip_encoded(&right[..discard.saturating_sub(left.len())], decoder);
        }
        tail.drain(..discard);
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => tail.extend(&chunk[..n]),
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    let end = decode_tail(tail.make_contiguous(), state);
    let room = MAX_OUTPUT_BYTES - TRUNCATION.len();
    start.truncate(start.floor_char_boundary(room / 2));
    let skip = end.len().saturating_sub(room - start.len());
    start.push_str(TRUNCATION);
    start.push_str(&end[end.ceil_char_boundary(skip)..]);
    start
}

/// Limit allocation before the newline arrives. A malformed or non-UTF-8
/// line must not stop the reader and leave the process blocked on its pipe.
pub(crate) fn read_output_lines(reader: impl Read, mut emit: impl FnMut(String)) {
    let mut reader = BufReader::new(reader);
    let mut line = Vec::new();
    loop {
        line.clear();
        match reader
            .by_ref()
            .take(MAX_LOG_LINE_BYTES)
            .read_until(b'\n', &mut line)
        {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let split = line.last() != Some(&b'\n') && line.len() == MAX_LOG_LINE_BYTES as usize;
        if line.last() == Some(&b'\n') {
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
        }
        emit(decode_command_output(&line, split));
        if split && reader.skip_until(b'\n').is_err() {
            break;
        }
    }
}

pub(super) fn spawn_log_reader(
    reader: impl Read + Send + 'static,
    tail: OutputTail,
    label: &'static str,
    max_lines: usize,
) {
    std::thread::spawn(move || {
        read_output_lines(reader, |line| {
            let tagged = format!("[{label}] {line}");
            let text = tagged.trim().chars().take(400).collect();
            let mut lines = crate::shared::lock(&tail);
            lines.push_back(text);
            while lines.len() > max_lines {
                lines.pop_front();
            }
        });
    });
}

pub(super) fn snapshot_tail(tail: &OutputTail) -> String {
    crate::shared::lock(tail)
        .iter()
        .cloned()
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_exact_commands_and_marks_only_real_overflows() {
        let text = "a".repeat(MAX_OUTPUT_BYTES);
        assert_eq!(drain_capped_output(text.as_bytes()), text);
        for extra in [1, 8192, MAX_OUTPUT_BYTES * 3 + 5] {
            let output = format!("START{}END", "x".repeat(MAX_OUTPUT_BYTES + extra - 8));
            let value = drain_capped_output(output.as_bytes());
            assert_eq!(value.len(), MAX_OUTPUT_BYTES);
            assert!(value.starts_with("START") && value.ends_with("END"));
            assert_eq!(value.matches(TRUNCATION).count(), 1);
        }
    }

    #[test]
    fn clipped_structured_stdout_does_not_look_like_a_complete_document() {
        let json = serde_json::json!({"value":"x".repeat(MAX_OUTPUT_BYTES+100)}).to_string();
        let partial = drain_capped_output(json.as_bytes());
        assert!(partial.starts_with('{') && partial.ends_with('}'));
        assert!(serde_json::from_str::<serde_json::Value>(&partial).is_err());
    }

    #[test]
    fn unicode_boundary_cuts_preserve_headers_and_trailing_failures() {
        let text = format!("PREFIX-MARK\n{}\nEND-诊断\n", "中🧭".repeat(70000));
        for bytes in [
            text.as_bytes().to_vec(),
            std::iter::once(0xfeff)
                .chain(text.encode_utf16())
                .flat_map(u16::to_le_bytes)
                .collect(),
            std::iter::once(0xfeff)
                .chain(text.encode_utf16())
                .flat_map(u16::to_be_bytes)
                .collect(),
        ] {
            let value = drain_capped_output(bytes.as_slice());
            assert!(value.starts_with("PREFIX-MARK\n中🧭"));
            assert!(value.ends_with("中🧭\nEND-诊断\n"));
            assert!(!value.contains('�'));
            assert!(value.contains(TRUNCATION));
            assert!(value.len() <= MAX_OUTPUT_BYTES);
        }
    }

    #[test]
    fn legacy_multibyte_logs_keep_the_last_line_across_misaligned_cuts() {
        let codec = encoding_rs::GB18030;
        for unit in ["中", "𠀀"] {
            let bytes = codec.encode(unit).0;
            for pad in ["", "a", "ab", "abc"] {
                let error = format!("最后失败！{pad}");
                let mut log = bytes.repeat(MAX_OUTPUT_BYTES / bytes.len() + 32);
                log.extend_from_slice(&codec.encode(&error).0);
                let output = drain_capped_output(log.as_slice());
                assert!(output.starts_with(unit));
                assert!(output.ends_with(&error));
                assert!(!output.contains('�'));
            }
        }
    }

    #[test]
    fn a_clipped_live_log_line_keeps_its_original_text_encoding() {
        let bytes = format!("{}\nnext\n", "中".repeat(5000));
        let mut lines = Vec::new();
        read_output_lines(bytes.as_bytes(), |line| lines.push(line));
        assert_eq!(lines, ["中".repeat(1365), "next".to_owned()]);
    }

    #[test]
    fn large_and_non_utf8_log_lines_do_not_hide_subsequent_output() {
        let mut bytes = vec![b'x'; 1_000_000];
        bytes.extend_from_slice(b"\r\n\xc4\xe3\xba\xc3\r\nlast");
        let mut lines = Vec::new();
        read_output_lines(bytes.as_slice(), |line| lines.push(line));
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0].len(), MAX_LOG_LINE_BYTES as usize);
        assert_eq!(lines[1], "你好");
        assert_eq!(lines[2], "last");
    }
}
