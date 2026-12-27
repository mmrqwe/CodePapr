use super::arguments::{arg_bool, arg_usize, require_path};
use super::permissions::{allow_codepapr_apps, ensure_codepapr_access, ensure_external_allowed};
use super::{commit_planned_patch_writes, PlannedPatchWrite, TurnFiles};
use super::{HostedOutcome, HostedToolCancellation, RuntimeToolContext, ToolRequest};
use crate::events::SharedEventSink;
use crate::workspace_fs;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;

/// AST 语法预检（对齐 TS workspaceToolContext.astPreCheck）：仅当修改「增加」
/// 语法错误数时拒绝落盘；无 tree-sitter 支持的语言降级为 note，绝不阻断。
/// 返回 (rejected 原因, 降级 note)。
pub(super) fn ast_pre_check(
    relative_path: &str,
    before: &str,
    after: &str,
) -> (Option<String>, Option<String>) {
    let Some(language_id) = crate::agent_runtime_lsp::lsp_language_from_path(relative_path) else {
        return (
            None,
            Some(format!(
                "AST 语法预检跳过：无法识别 {relative_path} 的语言类型。"
            )),
        );
    };
    let before_check = crate::symbol_provider::check_syntax_for_language(language_id, before);
    let after_check = crate::symbol_provider::check_syntax_for_language(language_id, after);
    if !before_check.supported || !after_check.supported {
        return (
            None,
            Some(format!(
                "AST 语法预检跳过：{language_id} 无 tree-sitter 语法支持。"
            )),
        );
    }
    if after_check.error_count > before_check.error_count {
        let sample: Vec<String> = after_check
            .errors
            .iter()
            .take(5)
            .map(|e| format!("L{}:{}({})", e.line, e.column, e.kind))
            .collect();
        let sample = if sample.is_empty() {
            "未定位到具体位置".to_string()
        } else {
            sample.join("、")
        };
        return (
            Some(format!(
                "AST 语法预检拦截：修改后语法错误从 {} 增至 {}（{sample}）。修改已取消，请检查括号/引号闭合后重试。",
                before_check.error_count, after_check.error_count
            )),
            None,
        );
    }
    (None, None)
}

/// 只记录用于提示的前 8 个行号。重复片段很多时不能逐次重扫整个前缀。
pub(super) fn search_occurrence_lines(content: &str, search: &str) -> (Vec<usize>, usize) {
    if search.is_empty() {
        return (Vec::new(), 0);
    }
    let search_lf = normalize_crlf(search);
    let content_lf = normalize_crlf(content);
    let mut lines = Vec::new();
    let mut matches = content_lf.match_indices(search_lf.as_ref());
    let (mut previous, mut line) = (0, 1);
    for (start, _) in matches.by_ref().take(8) {
        line += content_lf[previous..start].matches('\n').count();
        lines.push(line);
        previous = start;
    }
    (lines, matches.count())
}

fn normalize_crlf(text: &str) -> std::borrow::Cow<'_, str> {
    if text.contains("\r\n") {
        text.replace("\r\n", "\n").into()
    } else {
        text.into()
    }
}

/// 多处匹配消歧预检（对齐 TS describeAmbiguousMatches）：报出前 8 处行号与所在
/// 符号，并澄清 expectedOccurrences 不能消歧。None = 无歧义（交给通用报错）。
pub(super) fn describe_ambiguous_matches(
    relative_path: &str,
    content: &str,
    search: &str,
) -> Option<String> {
    let (lines, extra) = search_occurrence_lines(content, search);
    if lines.len() <= 1 {
        return None;
    }
    let mut symbols: Vec<(usize, String)> =
        crate::agent_runtime_lsp::lsp_language_from_path(relative_path)
            .map(|language_id| {
                let mut syms: Vec<(usize, String)> =
                    crate::symbol_provider::extract_file_symbols_for_language(language_id, content)
                        .into_iter()
                        .map(|s| (s.line, format!("{} {}", s.kind, s.name)))
                        .collect();
                syms.sort_by_key(|(line, _)| *line);
                syms
            })
            .unwrap_or_default();
    symbols.dedup_by_key(|(line, _)| *line);
    let details: Vec<String> = lines
        .iter()
        .map(
            |line| match symbols.iter().filter(|(l, _)| l <= line).last() {
                Some((_, sym)) => format!("  L{line}（位于 {sym}）"),
                None => format!("  L{line}"),
            },
        )
        .collect();
    let omitted = if extra > 0 {
        format!("\n  …其余 {extra} 处省略")
    } else {
        String::new()
    };
    Some(format!(
        "匹配到 {} 处相同文本块，无法确定修改目标。请加长 search 纳入上下唯一内容，或设置 replaceAll=true（expectedOccurrences 只能校验数量，不能消歧）：\n{}{}",
        lines.len() + extra,
        details.join("\n"),
        omitted
    ))
}

/// 写后验证回读：Ok(None)=字节一致确认；Ok(Some(note))=回读本身失败（外部路径
/// once 授权被消费等场景），降级为提示而非误报回滚；Err=内容不一致（需回滚）。
pub(super) fn verify_written_text(
    workspace_path: &str,
    relative_path: &str,
    expected: &str,
) -> Result<Option<String>, String> {
    verify_written_target(workspace_path, relative_path, expected).map(|(_, note)| note)
}

pub(super) fn verify_written_target(
    workspace_path: &str,
    relative_path: &str,
    expected: &str,
) -> Result<(Option<String>, Option<String>), String> {
    // 编码后文件可能比 UTF-8 文本更长，如 UTF-16。必须读取完整原文后比较。
    let verified = match workspace_fs::read::read_text_file_impl(
        workspace_path.to_string(),
        relative_path.to_string(),
        Some(workspace_fs::MAX_READ_BYTES),
        None,
        None,
        None,
        None,
    ) {
        Ok(verified) => verified,
        Err(err) => {
            // 刚获批的外部路径可能携带 only-once 读权限；验证回读失败不应
            // 否决一次已成功落盘的重命名写入（rename 本身是原子的）。
            return Ok((
                None,
                Some(format!(
                    "{relative_path} 写后验证回读失败（{err}），内容未逐字节确认。"
                )),
            ));
        }
    };
    if verified.truncated_by_bytes || verified.truncated_by_range || verified.content != expected {
        return Err(format!(
            "文件写入验证失败：{relative_path} 写入后内容与预期不一致。可能由云同步锁或文件系统问题导致，请重试。"
        ));
    }
    Ok((Some(verified.path), None))
}

/// 写后 LSP 诊断钩子（对齐 TS lspDiagnosticsHook 文案）：best-effort，
/// 诊断失败绝不阻断已成功的写入，只降级为 note。返回 (note, diagnostics?)。
pub(super) fn lsp_diagnostics_feedback(
    sink: &SharedEventSink,
    workspace_path: &str,
    relative_path: &str,
) -> (String, Option<Value>) {
    let Some(language_id) = crate::agent_runtime_lsp::lsp_language_from_path(relative_path) else {
        return (
            format!("LSP 诊断跳过：无法识别 {relative_path} 的语言类型。"),
            None,
        );
    };
    match crate::agent_runtime_lsp::dispatch(
        Some(&**sink),
        workspace_path,
        "workspace_lsp_diagnostics",
        &json!({ "relativePath": relative_path }),
    ) {
        Ok((value, _)) => {
            let count = value
                .get("totalCount")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            let diagnostics = value.get("diagnostics").cloned().unwrap_or_else(|| json!([]));
            if count == 0 {
                ("LSP 检查通过，无编译错误。".to_string(), Some(diagnostics))
            } else {
                (
                    format!("修改已应用，但触发 {count} 个编译诊断，请检查并继续修复。"),
                    Some(diagnostics),
                )
            }
        }
        Err(_) => (
            format!("LSP 诊断跳过：{language_id} 文档同步失败或无可用 LSP，诊断可能不是最新。如需确证请运行 diagnostics。"),
            None,
        ),
    }
}

/// 位置后缀只用于 read 的行窗口。编辑、AST 预检和写后校验必须使用同一个完整文件。
pub(super) fn mutation_path(args: &Value) -> Result<String, String> {
    let path = crate::shared::sanitize_workspace_path_input(Some(&require_path(args)?));
    if path.is_empty() || path == "." {
        return Err("写入文件路径不能为空".into());
    }
    Ok(path)
}

pub(crate) fn read_for_patch(
    workspace: &str,
    path: &str,
) -> Result<workspace_fs::types::ReadFileResult, String> {
    workspace_fs::write::reject_file_symlink(&Path::new(workspace).join(path))?;
    let current = workspace_fs::read::read_text_file_impl(
        workspace.to_owned(),
        path.to_owned(),
        Some(workspace_fs::MAX_READ_BYTES),
        None,
        None,
        None,
        None,
    )?;
    if current.truncated_by_bytes || current.truncated_by_range {
        return Err(format!(
            "文件 {path} 读取不完整（可能超过 20MB 上限），无法打补丁"
        ));
    }
    Ok(current)
}

pub(super) fn apply_multi_patch(
    sink: &SharedEventSink,
    runtime_id: &str,
    ctx: &RuntimeToolContext,
    req: &ToolRequest,
    cancel: &HostedToolCancellation,
    versions: &TurnFiles<'_>,
) -> Result<HostedOutcome, String> {
    let patches = req
        .arguments
        .get("patches")
        .and_then(Value::as_array)
        .filter(|patches| !patches.is_empty())
        .ok_or_else(|| "patches 必须是非空数组".to_string())?;
    let mut planned: Vec<PlannedPatchWrite> = Vec::new();
    let mut by_path = HashMap::new();
    let mut by_target = HashMap::<String, usize>::new();
    for (index, patch) in patches.iter().enumerate() {
        let path = mutation_path(patch)?;
        // Path equality normalizes internal "." and repeated separators, so
        // "./a", "a" and an absolute workspace path share one pending edit.
        let key = Path::new(&ctx.workspace_path).join(&path);
        let file_index = match by_path.get(&key) {
            Some(&file_index) => file_index,
            None => {
                ensure_codepapr_access(&path, "write", &ctx.mode, allow_codepapr_apps(ctx, req))?;
                ensure_external_allowed(sink, runtime_id, ctx, req, &path, "write", cancel)?;
                let current = read_for_patch(&ctx.workspace_path, &path)?;
                versions.expected(&path, &current.path)?;
                // 同一文件可能经不同目录别名访问。每个别名单独检查后合并补丁。
                let file_index = if let Some(&id) = by_target.get(&current.path) {
                    if planned[id].before.as_ref() != Some(&current.content) {
                        return Err(format!("文件 {path} 在补丁准备期间已修改，请重新读取"));
                    }
                    id
                } else {
                    by_target.insert(current.path, planned.len());
                    planned.push(PlannedPatchWrite {
                        path: path.clone(),
                        before: Some(current.content.clone()),
                        after: current.content,
                    });
                    planned.len() - 1
                };
                by_path.insert(key, file_index);
                file_index
            }
        };
        let entry = &mut planned[file_index];
        let patched = apply_patch_args(&path, &entry.after, patch)
            .map_err(|err| format!("补丁 {} ({path}) 应用失败: {err}", index + 1))?;
        entry.after = patched.content;
    }
    // 前置 AST 语法预检：任一文件引入新语法错误则整体拦截、全部不落盘（对齐 TS #25）
    let mut notes: Vec<String> = Vec::new();
    for entry in &planned {
        let Some(before) = entry.before.as_deref() else {
            continue;
        };
        let (rejected, note) = ast_pre_check(&entry.path, before, &entry.after);
        if let Some(rejected) = rejected {
            return Err(format!("{}: {rejected}", entry.path));
        }
        if let Some(note) = note {
            notes.push(format!("{}: {note}", entry.path));
        }
    }
    let results = commit_planned_patch_writes(&ctx.workspace_path, &planned, Some(cancel))?;
    for (path, index) in by_target {
        versions.record(&planned[index].path, &path, &planned[index].after);
    }
    let mut files: Vec<Value> = Vec::new();
    let mut mutated: Vec<String> = Vec::new();
    for ((result, verify_note), entry) in results.into_iter().zip(&planned) {
        if let Some(verify_note) = verify_note {
            notes.push(format!("{}: {verify_note}", entry.path));
        }
        // 后置 LSP 诊断钩子：返回编译诊断供模型继续修复（无 LSP 则降级 note）
        let (diag_note, diagnostics) =
            lsp_diagnostics_feedback(sink, &ctx.workspace_path, &entry.path);
        notes.push(format!("{}: {diag_note}", entry.path));
        let mut file = json!({
            "path": result.path,
            "bytes": result.bytes,
            "change": result.change,
        });
        if let Some(diagnostics) = diagnostics {
            file["diagnostics"] = diagnostics;
        }
        mutated.push(result.path.clone());
        files.push(file);
    }
    Ok(HostedOutcome {
        result: Ok(json!({
            "files": files,
            "totalFiles": files.len(),
            "totalPatches": patches.len(),
            "notes": notes,
        })),
        mutated,
    })
}

#[derive(Debug)]
pub(crate) struct PatchedContent {
    pub(super) content: String,
    pub(super) replacements: usize,
}

pub(super) fn text_arg<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{key} 必须是字符串"))
}

pub(super) fn check_write_size(bytes: usize) -> Result<(), String> {
    if bytes > workspace_fs::MAX_WRITE_BYTES {
        return Err(format!(
            "写入内容超过上限 {} bytes",
            workspace_fs::MAX_WRITE_BYTES
        ));
    }
    Ok(())
}

pub(super) fn apply_patch_args(
    path: &str,
    content: &str,
    args: &Value,
) -> Result<PatchedContent, String> {
    let search = text_arg(args, "search")?;
    if arg_bool(args, "replaceAll") != Some(true) {
        if let Some(message) = describe_ambiguous_matches(path, content, search) {
            return Err(message);
        }
    }
    apply_search_replace(
        content,
        search,
        text_arg(args, "replace")?,
        arg_bool(args, "replaceAll"),
        arg_usize(args, "expectedOccurrences"),
    )
}

pub(crate) fn apply_search_replace(
    content: &str,
    search: &str,
    replace: &str,
    replace_all: Option<bool>,
    expected_occurrences: Option<usize>,
) -> Result<PatchedContent, String> {
    if search.is_empty() {
        return Err("search 不能为空".to_string());
    }
    let search_lf = normalize_crlf(search);
    let replace_lf = normalize_crlf(replace);
    let content_lf = normalize_crlf(content);
    let file_has_crlf = content_lf.len() != content.len();
    let occurrences = content_lf.matches(search_lf.as_ref()).count();
    if occurrences == 0 {
        return Err(
            "未找到要替换的文本块，请用 read 重新读取文件并核对 search 的内容和空白".to_string(),
        );
    }
    if let Some(expected) = expected_occurrences {
        if expected != occurrences {
            return Err(format!("预期匹配 {expected} 处，实际匹配 {occurrences} 处"));
        }
    }
    if occurrences > 1 && replace_all != Some(true) {
        let extra = if expected_occurrences.is_some() {
            "（expectedOccurrences 只能校验数量，不能消歧；请加长 search 或设置 replaceAll=true）"
        } else {
            ""
        };
        return Err(format!(
            "匹配到 {occurrences} 处文本块，请改用更精确的 search 或设置 replaceAll=true{extra}"
        ));
    }
    if search_lf == replace_lf {
        return Err("替换前后内容完全一致，search 和 replace 不能相同".to_string());
    }
    // Check the minimum possible length before replaceAll allocates a buffer.
    // Restoring original line endings may subsequently add one byte per LF.
    let retained = content_lf.len() - occurrences * search_lf.len();
    check_write_size(retained.saturating_add(occurrences.saturating_mul(replace_lf.len())))?;
    let mixed_eol = file_has_crlf
        && content.bytes().enumerate().any(|(index, byte)| {
            byte == b'\n' && (index == 0 || content.as_bytes()[index - 1] != b'\r')
        });
    let content = if mixed_eol {
        splice_mixed_eol(content, &content_lf, &search_lf, &replace_lf)
    } else {
        let patched_lf = content_lf.replace(search_lf.as_ref(), &replace_lf);
        if file_has_crlf {
            patched_lf.replace('\n', "\r\n")
        } else {
            patched_lf
        }
    };
    check_write_size(content.len())?;
    Ok(PatchedContent {
        content,
        replacements: occurrences,
    })
}

fn splice_mixed_eol(original: &str, content_lf: &str, search: &str, replace: &str) -> String {
    // 每个 CRLF 在匹配文本中少一个字节；映射回原文时，换行偏移指向 CR。
    let crlf_offsets: Vec<usize> = original
        .match_indices("\r\n")
        .enumerate()
        .map(|(removed, (index, _))| index - removed)
        .collect();
    let original_offset = |offset| offset + crlf_offsets.partition_point(|&cr| cr < offset);
    let mut matches = content_lf
        .match_indices(search)
        .map(|(start, _)| start)
        .peekable();
    let first_start = *matches.peek().expect("mixed-EOL splice requires a match");
    let eol = match content_lf[first_start..].find('\n') {
        Some(index) if crlf_offsets.binary_search(&(first_start + index)).is_ok() => "\r\n",
        None if crlf_offsets.len() > content_lf.matches('\n').count() - crlf_offsets.len() => {
            "\r\n"
        }
        _ => "\n",
    };
    let replace = replace.replace('\n', eol);
    let mut output = String::with_capacity(original.len());
    let mut cursor = 0;
    while let Some(start) = matches.next() {
        let end = start + search.len();
        output.push_str(&original[cursor..original_offset(start)]);
        output.push_str(&replace);
        // 匹配末行的行尾跟随替换文本，除非这处换行已经属于下一段匹配。
        let include_eol = !search.ends_with('\n')
            && content_lf.as_bytes().get(end) == Some(&b'\n')
            && matches.peek() != Some(&end);
        if include_eol {
            output.push_str(eol);
        }
        cursor = original_offset(end + usize::from(include_eol));
    }
    output.push_str(&original[cursor..]);
    output
}
