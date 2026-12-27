//! LSP positions count UTF-16 code units. Rust strings, regex matches and
//! tree-sitter points use UTF-8 bytes. A line never includes its terminator.

pub(crate) fn line_start_offsets(text: &str) -> Vec<usize> {
    let mut offsets = vec![0];
    for (i, byte) in text.bytes().enumerate() {
        if byte == b'\n' || (byte == b'\r' && text.as_bytes().get(i + 1) != Some(&b'\n')) {
            offsets.push(i + 1);
        }
    }
    offsets
}

pub(crate) fn iter_lines<'a>(
    text: &'a str,
    offsets: &'a [usize],
) -> impl Iterator<Item = (usize, &'a str)> + 'a {
    (0..offsets.len()).map(move |line| (line, line_text(text, offsets, line).unwrap_or("")))
}

pub(crate) fn line_text<'a>(text: &'a str, offsets: &[usize], line: usize) -> Option<&'a str> {
    let start = *offsets.get(line)?;
    let end = offsets.get(line + 1).copied().unwrap_or(text.len());
    Some(text.get(start..end)?.trim_end_matches(['\r', '\n']))
}

pub(crate) fn byte_to_column(line: &str, byte: usize) -> usize {
    line.get(..byte)
        .map(|s| s.encode_utf16().count())
        .unwrap_or(0)
}

/// Reject positions outside the line or between the halves of a surrogate pair.
pub(crate) fn column_to_byte(text: &str, mut units: usize) -> Option<usize> {
    for (offset, ch) in text.char_indices() {
        if units == 0 {
            return Some(offset);
        }
        if matches!(ch, '\r' | '\n') {
            return None;
        }
        units = units.checked_sub(ch.len_utf16())?;
    }
    (units == 0).then_some(text.len())
}

pub(crate) fn identifier_at_position(
    text: &str,
    offsets: &[usize],
    line: usize,
    column: usize,
) -> Option<(String, usize, usize)> {
    let line = line_text(text, offsets, line)?;
    let byte = column_to_byte(line, column)?;
    let separator = |ch: char| !(ch.is_alphanumeric() || matches!(ch, '_' | '$'));
    let left = line[..byte].rsplit(separator).next()?;
    let right = line[byte..].split(separator).next()?;
    if left.is_empty() && right.is_empty() {
        return None;
    }
    Some((
        format!("{left}{right}"),
        column - left.encode_utf16().count(),
        column + right.encode_utf16().count(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_positions_observe_each_line_ending_and_surrogate_boundary() {
        let text = "a\rb\r\nc\n🚀名字()";
        let offsets = line_start_offsets(text);
        assert_eq!(offsets, [0, 2, 5, 7]);
        assert_eq!(line_text(text, &offsets, 1), Some("b"));
        assert!(identifier_at_position(text, &offsets, 3, 1).is_none());
        assert_eq!(
            identifier_at_position(text, &offsets, 3, 3),
            Some(("名字".into(), 2, 4))
        );
        assert!(column_to_byte(text, 2).is_none());
    }
}
