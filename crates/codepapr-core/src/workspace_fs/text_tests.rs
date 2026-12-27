use super::{read, search, write};
use crate::test_helpers::TestWorkspace;
use std::fs;

const PATH: &str = "sample.txt";

fn read_sample(ws: &TestWorkspace) -> super::types::ReadFileResult {
    read::read_text_file_impl(
        ws.workspace_arg(),
        PATH.into(),
        Some(1000),
        None,
        None,
        None,
        None,
    )
    .unwrap()
}

fn find(ws: &TestWorkspace, query: &str) -> super::types::SearchResult {
    search::search_workspace_text_impl(
        ws.workspace_arg(),
        query.into(),
        Some(false),
        Some(false),
        Some(1),
        None,
        None,
        None,
        None,
    )
    .unwrap()
}

#[test]
fn editing_cannot_overwrite_undecodable_bytes_or_incomplete_code_units() {
    let ws = TestWorkspace::new("encoding-edit");
    let file = ws.file_path(PATH);
    for bytes in [
        b"hello \xe9 world\n".as_slice(),
        b"\xef\xbb\xbfhello \xe4\xb8",
        b"\xff\xfeh\0i\0x",
        b"\xfe\xff\0h\0ix",
    ] {
        fs::write(&file, bytes).unwrap();
        let result = write::write_text_file_impl(ws.workspace_arg(), PATH.into(), "updated".into());
        assert!(result.is_err(), "overwrote undecodable input {bytes:?}");
        assert_eq!(fs::read(&file).unwrap(), bytes);
    }
}

#[test]
fn edited_text_must_still_decode_to_the_requested_content() {
    let ws = TestWorkspace::new("encoding-roundtrip");
    let file = ws.file_path(PATH);
    let ambiguous = encoding_rs::GB18030.decode(b"\xc2\xa1").0;
    for (original, text) in [
        (b"a\0b\0".as_slice(), "x"),
        (b"\0a\0b".as_slice(), "中文"),
        (b"\xc4\xe3\xba\xc3".as_slice(), ambiguous.as_ref()),
    ] {
        fs::write(&file, original).unwrap();
        let saved = write::write_text_file_impl(ws.workspace_arg(), PATH.into(), text.to_owned());
        assert!(
            saved.is_err(),
            "wrote {original:?} as ambiguous text {text:?}"
        );
        assert_eq!(fs::read(&file).unwrap(), original);
    }
    // GB18030 and UTF-8 agree on plain ASCII. This change is reversible.
    write::write_text_file_impl(ws.workspace_arg(), PATH.into(), "ok".into()).unwrap();
    assert_eq!(read_sample(&ws).content, "ok");

    fs::write(&file, b"a\0b\0").unwrap();
    write::write_text_file_impl(ws.workspace_arg(), PATH.into(), "ok".into()).unwrap();
    assert_eq!(fs::read(&file).unwrap(), b"o\0k\0");
    write::write_text_file_impl(ws.workspace_arg(), PATH.into(), String::new()).unwrap();
    assert_eq!(read_sample(&ws).content, "");
}

#[test]
fn valid_gbk_at_eof_is_not_a_truncated_utf8_preview() {
    let ws = TestWorkspace::new("gbk-at-eof");
    let file = ws.file_path(PATH);
    let bytes = b"status:\xe4\xb8";
    let expected = encoding_rs::GB18030.decode(bytes).0;
    fs::write(&file, bytes).unwrap();
    let result = read_sample(&ws);
    assert!(!result.truncated_by_bytes);
    assert_eq!(result.content, expected);
    assert_eq!(find(&ws, &expected).matches.len(), 1);
    let content = result.content.replace("status", "code");
    let saved = write::write_text_file_impl(ws.workspace_arg(), PATH.into(), content).unwrap();
    assert_eq!(saved.encoding.as_deref(), Some("gb18030"));
    assert_eq!(fs::read(file).unwrap(), b"code:\xe4\xb8");
}

#[test]
fn clipped_utf16_preview_stops_before_a_split_surrogate_pair() {
    let ws = TestWorkspace::new("utf16-surrogates");
    for bom in [true, false] {
        let prefix = "x".repeat(if bom { 498 } else { 499 });
        let mut bytes = if bom { vec![0xff, 0xfe] } else { vec![] };
        bytes.extend(
            format!("{prefix}🚀!")
                .encode_utf16()
                .flat_map(u16::to_le_bytes),
        );
        fs::write(ws.file_path(PATH), bytes).unwrap();
        let result = read_sample(&ws);
        assert!(result.truncated_by_bytes);
        assert_eq!(result.content, prefix);
    }
}

#[tokio::test]
async fn batch_matches_the_decoded_byte_limit_of_a_single_read() {
    let ws = TestWorkspace::new("utf16-batch");
    let mut bytes = vec![0xfe, 0xff];
    bytes.extend("字".repeat(498).encode_utf16().flat_map(u16::to_be_bytes));
    fs::write(ws.file_path(PATH), bytes).unwrap();
    let single = read_sample(&ws);
    let batch = read::read_text_files_batch(ws.workspace_arg(), vec![PATH.into()], Some(1000))
        .await
        .unwrap();
    assert_eq!(batch.len(), 1);
    assert_eq!(batch[0].bytes, single.bytes);
    assert_eq!(batch[0].content, single.content);
    assert!(single.truncated_by_bytes);
    assert_eq!(batch[0].truncated, single.truncated_by_bytes);
}

#[tokio::test]
async fn batch_cache_verification_uses_the_exact_bytes_without_sending_text() {
    let ws = TestWorkspace::new("graph-digests");
    let path = ws.file_path(PATH);
    fs::write(&path, "export const foo = 1;\r\n").unwrap();
    let time = fs::metadata(&path).unwrap().modified().unwrap();
    let read = |digest_only| {
        read::read_graph_sources(ws.workspace_arg(), vec![PATH.into()], Some(1000), digest_only)
    };
    let source = read(false).await.unwrap().pop().unwrap();
    let check = read(true).await.unwrap().pop().unwrap();
    assert!(!source.content.is_empty());
    assert_eq!(source.digest.len(), 64);
    assert_eq!(source.digest, check.digest);
    assert!(check.content.is_empty());
    assert!(!check.truncated);

    fs::write(&path, "export const bar = 1;\r\n").unwrap();
    fs::OpenOptions::new().write(true).open(&path).unwrap().set_modified(time).unwrap();
    let changed = read(true).await.unwrap().pop().unwrap();
    assert_eq!(check.bytes, changed.bytes);
    assert_ne!(changed.digest, check.digest);
    assert_eq!(changed.digest, read(false).await.unwrap()[0].digest);
    fs::write(&path, "x".repeat(1001)).unwrap();
    assert!(read(true).await.unwrap()[0].truncated);
}

#[tokio::test]
async fn batch_distinguishes_an_exact_file_from_a_prefix_of_the_same_length() {
    let ws = TestWorkspace::new("graph-batch");
    fs::write(ws.file_path("full.py"), "x".repeat(1000)).unwrap();
    fs::write(ws.file_path("clipped.py"), "x".repeat(1001)).unwrap();
    let batch = read::read_text_files_batch(
        ws.workspace_arg(),
        vec!["full.py".into(), "clipped.py".into()],
        Some(1000),
    )
    .await
    .unwrap();
    assert_eq!(batch.len(), 2);
    assert_eq!(batch[0].content, batch[1].content);
    let response = serde_json::to_value(batch).unwrap();
    assert_eq!(response[0]["truncated"], false);
    assert_eq!(response[1]["truncated"], true);
}

#[test]
fn long_line_search_shows_the_hit_and_bounds_surrounding_context() {
    let ws = TestWorkspace::new("long-line-grep");
    let long = "字".repeat(40_000);
    fs::write(
        ws.file_path(PATH),
        format!("{long}\r\n{long}needle\r\n{long}"),
    )
    .unwrap();
    let result = find(&ws, "needle");
    let hit = &result.matches[0];
    assert_eq!((hit.line, hit.column), (2, Some(40_001)));
    assert!(hit.preview.contains("needle"));
    assert!(hit.preview.chars().count() <= 240);
    for lines in [&hit.context_before, &hit.context_after] {
        let context = &lines.as_ref().unwrap()[0];
        assert!(context.chars().count() <= 512);
        assert!(context.ends_with('…'));
    }
}

#[test]
fn cli_search_honors_spaces_at_the_literal_and_regex_boundaries() {
    let ws = TestWorkspace::new("grep-space");
    fs::write(ws.file_path(PATH), "constellation\r\n  const value\r\n").unwrap();
    let literal = find(&ws, "const ");
    assert_eq!(literal.matches.len(), 1);
    assert_eq!(literal.matches[0].line, 2);
    let regex = search::search_workspace_text_impl(
        ws.workspace_arg(),
        "^  ".into(),
        None,
        Some(true),
        None,
        None,
        None,
        None,
        None,
    )
    .unwrap();
    assert_eq!(regex.matches.len(), 1);
    assert_eq!(regex.matches[0].line, 2);
}

#[test]
fn zero_width_search_after_trailing_whitespace_is_renderable() {
    let ws = TestWorkspace::new("grep-end-anchor");
    let line = format!("{}{}", "字".repeat(400), " ".repeat(400));
    fs::write(ws.file_path(PATH), line).unwrap();
    let result = search::search_workspace_text_impl(
        ws.workspace_arg(),
        "$".into(),
        None,
        Some(true),
        None,
        None,
        None,
        None,
        None,
    )
    .unwrap();
    assert_eq!(result.matches[0].column, Some(801));
    assert!(result.matches[0].preview.ends_with('字'));
}

#[test]
fn gb18030_case_folding_agrees_with_utf8() {
    let ws = TestWorkspace::new("gbk-casefold");
    let text = "oK";
    fs::write(ws.file_path("utf8.txt"), text).unwrap();
    fs::write(ws.file_path("gbk.txt"), encoding_rs::GB18030.encode(text).0).unwrap();
    assert_eq!(find(&ws, "ok").matches.len(), 2);
}
