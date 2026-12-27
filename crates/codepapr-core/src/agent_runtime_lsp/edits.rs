//! Validate the full workspace edit before publishing any changes. The patch
//! writer rechecks the original text and restores earlier files on failure.
use super::relative_from_uri;
use crate::agent_runtime_tools::{
    commit_planned_patch_writes, read_for_patch, HostedToolCancellation, PlannedPatchWrite,
    TurnFiles,
};
use crate::symbol_provider::positions::column_to_byte;
use crate::workspace_fs::types::ReadFileResult;
use serde_json::{json, Value};
use std::collections::HashSet;

pub(super) fn visit_changes(
    edit: &Value,
    mut visit: impl FnMut(&str, Option<i32>, &Value) -> Result<(), String>,
) -> Result<(), String> {
    if edit.is_null() {
        return Ok(());
    }
    if !edit.is_object() {
        return Err("无效的语言服务工作区改动".into());
    }
    if edit["changeAnnotations"]
        .as_object()
        .is_some_and(|annotations| annotations.values().any(|a| a["needsConfirmation"] == true))
    {
        return Err("语言服务要求单独确认这些改动，请在编辑器中确认后应用".into());
    }
    // A server can provide both forms. documentChanges is the versioned form.
    if let Some(changes) = edit.get("documentChanges").filter(|v| !v.is_null()) {
        for change in changes.as_array().ok_or("documentChanges 必须是数组")? {
            let uri = change
                .pointer("/textDocument/uri")
                .and_then(Value::as_str)
                .ok_or("语言服务返回了不支持的文件操作，未应用任何改动")?;
            let version = change
                .pointer("/textDocument/version")
                .filter(|version| !version.is_null())
                .map(|version| {
                    version
                        .as_i64()
                        .and_then(|v| i32::try_from(v).ok())
                        .ok_or("语言服务返回了无效的文档版本")
                })
                .transpose()?;
            visit(uri, version, &change["edits"])?;
        }
    } else if let Some(changes) = edit.get("changes").filter(|v| !v.is_null()) {
        for (uri, edits) in changes.as_object().ok_or("changes 必须是对象")? {
            visit(uri, None, edits)?;
        }
    }
    Ok(())
}

pub(super) struct EditBatch<'a> {
    cancel: Option<&'a HostedToolCancellation>,
    check_write: &'a dyn Fn(&str) -> Result<(), String>,
    versions: Option<&'a TurnFiles<'a>>,
    pub(super) documents: Option<crate::lsp::EditDocuments>,
    planned: Vec<PlannedPatchWrite>,
    targets: HashSet<String>,
    applied: usize,
}

impl<'a> EditBatch<'a> {
    pub(super) fn new(
        cancel: Option<&'a HostedToolCancellation>,
        check_write: &'a dyn Fn(&str) -> Result<(), String>,
    ) -> Self {
        Self {
            cancel,
            check_write,
            versions: None,
            documents: None,
            planned: Vec::new(),
            targets: HashSet::new(),
            applied: 0,
        }
    }

    pub(super) fn with_versions(mut self, versions: Option<&'a TurnFiles<'a>>) -> Self {
        self.versions = versions;
        self
    }

    pub(super) fn check_version(&self, path: &str, file: &ReadFileResult) -> Result<(), String> {
        if let Some(versions) = self.versions {
            versions.check(path, &file.path, Some(&file.content))?;
        }
        Ok(())
    }

    pub(super) fn check_path(&self, path: &str) -> Result<(), String> {
        if let Some(cancel) = self.cancel {
            cancel.check()?;
        }
        (self.check_write)(path)
    }

    pub(super) fn apply(
        mut self,
        workspace: &str,
        edit: &Value,
        source: Option<&ReadFileResult>,
    ) -> Result<(Value, Vec<String>), String> {
        self.prepare(workspace, edit, source)?;
        self.commit(workspace)
    }

    pub(super) fn prepare(
        &mut self,
        workspace: &str,
        edit: &Value,
        source: Option<&ReadFileResult>,
    ) -> Result<(), String> {
        visit_changes(edit, |uri, version, edits| {
            self.prepare_file(workspace, uri, version, edits, source)
        })
    }

    fn prepare_file(
        &mut self,
        workspace: &str,
        uri: &str,
        version: Option<i32>,
        edits: &Value,
        source: Option<&ReadFileResult>,
    ) -> Result<(), String> {
        let path = relative_from_uri(workspace, uri)
            .ok_or("语言服务返回了无效或不在当前工作区的文件地址")?;
        let edits = edits.as_array().ok_or("语言服务文件改动必须是数组")?;
        if edits.is_empty() {
            return Ok(());
        }
        self.check_path(&path)?;
        let current = read_for_patch(workspace, &path)?;
        if current.path != path {
            self.check_path(&current.path)?;
        }
        self.check_version(&path, &current)?;
        if let Some(documents) = &self.documents {
            documents.verify(uri, &path, version, &current.content)?;
        }
        if source.is_some_and(|s| s.path == current.path && s.content != current.content) {
            return Err(format!(
                "文件 {path} 在等待语言服务时已修改，请重新发起编辑"
            ));
        }
        if !self.targets.insert(current.path) {
            return Err(format!("语言服务对 {path} 返回了多组改动，无法安全合并"));
        }
        let (after, count) = apply_text_edits(&current.content, edits)
            .map_err(|err| format!("无法编辑 {path}: {err}"))?;
        if after != current.content {
            self.applied += count;
            self.planned.push(PlannedPatchWrite {
                path,
                before: Some(current.content),
                after,
            });
        }
        Ok(())
    }

    pub(super) fn commit(self, workspace: &str) -> Result<(Value, Vec<String>), String> {
        if crate::lsp::LspSession::stopped() {
            return Err("LSP server 已停止，未应用任何改动".into());
        }
        // A multi-file request may be cancelled while a later server is still
        // responding. Check every destination before the first write.
        for entry in &self.planned {
            self.check_path(&entry.path)?;
        }
        let writes = commit_planned_patch_writes(workspace, &self.planned, self.cancel)?;
        // A failed batch may have rolled back. Publish new versions only after success.
        if let Some(versions) = self.versions {
            for (entry, (written, _)) in self.planned.iter().zip(writes) {
                versions.record(&entry.path, &written.path, &entry.after);
            }
        }
        let changed: Vec<_> = self.planned.into_iter().map(|entry| entry.path).collect();
        Ok((
            json!({
                "available": true,
                "ok": !changed.is_empty(),
                "changedFiles": changed,
                "appliedEdits": self.applied,
                "failedFiles": [],
                "message": if changed.is_empty() {
                    "语言服务没有返回可应用的文本改动。".to_string()
                } else {
                    format!("已应用 {} 处语言服务改动。", self.applied)
                },
            }),
            changed,
        ))
    }
}

type Position = (usize, usize);

fn position(value: &Value) -> Result<Position, String> {
    let number = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_u64)
            .and_then(|n| usize::try_from(n).ok())
            .ok_or("缺少有效的语言服务行号或列号")
    };
    Ok((number("line")?, number("character")?))
}

// Convert sorted UTF-16 positions in a single forward pass. Repeatedly
// counting from the start made large renames quadratic in document size.
#[derive(Default)]
struct Cursor {
    position: Position,
    byte: usize,
}

impl Cursor {
    fn advance(&mut self, text: &str, target: Position) -> Result<usize, String> {
        if target < self.position {
            return Err("语言服务改动有重叠或范围倒置".into());
        }
        while self.position.0 < target.0 {
            let rest = &text[self.byte..];
            let eol = rest.find(['\r', '\n']).ok_or("语言服务行号超出文件范围")?;
            self.byte += eol
                + if rest[eol..].starts_with("\r\n") {
                    2
                } else {
                    1
                };
            self.position = (self.position.0 + 1, 0);
        }
        self.byte += column_to_byte(&text[self.byte..], target.1 - self.position.1)
            .ok_or("语言服务列号超出当前行或截断了 UTF-16 字符")?;
        self.position = target;
        Ok(self.byte)
    }
}

pub(super) fn apply_text_edits(content: &str, edits: &[Value]) -> Result<(String, usize), String> {
    let mut ordered = Vec::with_capacity(edits.len());
    for edit in edits {
        let range = &edit["range"];
        ordered.push((
            position(&range["start"])?,
            position(&range["end"])?,
            edit["newText"].as_str().ok_or("语言服务改动缺少 newText")?,
        ));
    }
    // Stable order preserves the server's order for insertions at the same position.
    ordered.sort_by_key(|&(start, end, _)| (start, end));
    let mut cursor = Cursor::default();
    let mut next = String::with_capacity(content.len());
    for (from, to, replacement) in ordered {
        let previous = cursor.byte;
        let start = cursor.advance(content, from)?;
        cursor.advance(content, to)?;
        next.push_str(&content[previous..start]);
        next.push_str(replacement);
    }
    next.push_str(&content[cursor.byte..]);
    Ok((next, edits.len()))
}
