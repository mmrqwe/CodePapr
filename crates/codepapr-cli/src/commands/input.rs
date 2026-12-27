use std::io::{self, IsTerminal, Read};

/// Finish reading redirected text before starting a turn. A failed read must
/// never turn a request with attached input into a different, bare prompt.
pub(super) fn piped_prompt() -> io::Result<Option<String>> {
    let stdin = io::stdin();
    if stdin.is_terminal() {
        return Ok(None);
    }
    read_prompt(stdin.lock())
}

fn read_prompt(mut source: impl Read) -> io::Result<Option<String>> {
    let mut text = String::new();
    source.read_to_string(&mut text).map_err(|error| {
        io::Error::new(
            error.kind(),
            format!("Could not read stdin as UTF-8: {error}"),
        )
    })?;
    let prompt = text.trim();
    Ok(if prompt.is_empty() {
        None
    } else if prompt.len() == text.len() {
        Some(text)
    } else {
        Some(prompt.to_owned())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_complete_multibyte_prompts_and_distinguishes_empty_input() {
        let content = "分析以下项目😃\n  保留缩进\n".repeat(4096);
        let text = read_prompt(content.as_bytes()).unwrap().unwrap();
        assert_eq!(text, content.trim());
        assert!(read_prompt(b" \r\n\t".as_slice()).unwrap().is_none());
        assert!(read_prompt(io::empty()).unwrap().is_none());
        let broken = &content.as_bytes()[..content.len() - 2];
        let error = read_prompt(broken).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(error.to_string().contains("UTF-8"));
    }

    #[test]
    fn propagates_pipe_failure_even_after_a_valid_prefix() {
        struct Broken;
        impl Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::ErrorKind::BrokenPipe.into())
            }
        }
        let partial = b"incomplete".as_slice().chain(Broken);
        assert_eq!(
            read_prompt(partial).unwrap_err().kind(),
            io::ErrorKind::BrokenPipe
        );
    }
}
