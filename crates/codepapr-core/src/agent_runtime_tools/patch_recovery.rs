use super::{verify_written_text, workspace_fs, HostedToolCancellation};
use std::sync::atomic::{AtomicBool, Ordering};
use workspace_fs::types::WriteFileResult;

type PatchWrite = (WriteFileResult, Option<String>);

/// 多文件 patch 的写盘条目：before = 写前原文（None 理论上仅防御性存在——
/// 规划阶段读取失败即整体报错，patch 不创建新文件），after = 拟落盘内容。
pub(crate) struct PlannedPatchWrite {
    pub(crate) path: String,
    pub(crate) before: Option<String>,
    pub(crate) after: String,
}

/// 写盘阶段原子化（对齐 TS 侧 workspaceFileTools.ts #25 的回滚语义）：
/// 逐文件「写入 + 写后验证」，任一文件失败则逆序回滚所有已落盘文件
/// （新建文件删除、旧文件恢复原文），整体报错。规划阶段已全量校验过
/// patch 匹配，走到这里的残余失败窗口只有 IO/文件系统层。
/// 返回 (写结果, 验证降级 note?)。
pub(crate) fn commit_planned_patch_writes(
    workspace_path: &str,
    planned: &[PlannedPatchWrite],
    cancel: Option<&HostedToolCancellation>,
) -> Result<Vec<PatchWrite>, String> {
    match cancel {
        Some(active) => active.publish(|flag| {
            commit_with_verifier(workspace_path, planned, Some(flag), verify_written_text)
        }),
        None => commit_with_verifier(workspace_path, planned, None, verify_written_text),
    }
}

fn commit_with_verifier(
    workspace_path: &str,
    planned: &[PlannedPatchWrite],
    cancelled: Option<&AtomicBool>,
    verify: impl Fn(&str, &str, &str) -> Result<Option<String>, String>,
) -> Result<Vec<PatchWrite>, String> {
    let total = planned.len();
    let mut results = Vec::with_capacity(total);
    let mut applied: Vec<&PlannedPatchWrite> = Vec::new();
    for (index, entry) in planned.iter().enumerate() {
        let result = workspace_fs::write::write_patch_file_if_active(
            workspace_path,
            &entry.path,
            &entry.after,
            entry.before.as_deref(),
            cancelled,
        )
        .and_then(|written| {
            // 写后验证可能发现外部修改。文件已经落盘，也必须纳入恢复范围。
            applied.push(entry);
            let note = verify(workspace_path, &entry.path, &entry.after)?;
            if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
                return Err("已取消".into());
            }
            Ok((written, note))
        });
        match result {
            Ok(pair) => results.push(pair),
            Err(failure) => {
                let (rolled_back, backup_failures) =
                    rollback_written_patch_files(workspace_path, &applied);
                let mut message = format!(
                    "patch 第 {}/{} 个文件 ({}) 写入失败: {failure}",
                    index + 1,
                    total,
                    entry.path
                );
                if rolled_back > 0 {
                    message.push_str(&format!("；已自动回滚前 {rolled_back} 个文件"));
                }
                if !backup_failures.is_empty() {
                    message.push_str(&format!(
                        "；{} 个文件回滚失败：{}。请手动恢复或从对话检查点回滚",
                        backup_failures.len(),
                        backup_failures.join("，")
                    ));
                }
                return Err(message);
            }
        }
    }
    Ok(results)
}

/// 只还原本批次留下的内容。用户保存了新版本时保留现场，并另存补丁前的原文。
fn restore_if_unchanged(workspace_path: &str, entry: &PlannedPatchWrite) -> Result<(), String> {
    if let Some(before) = &entry.before {
        workspace_fs::write::write_patch_file(
            workspace_path,
            &entry.path,
            before,
            Some(&entry.after),
        )
        .map(|_| ())
    } else {
        if super::read_for_patch(workspace_path, &entry.path)?.content != entry.after {
            return Err("文件已在写入后被修改，保留当前版本".into());
        }
        let target = std::path::Path::new(workspace_path).join(&entry.path);
        std::fs::remove_file(&target)
            .map_err(|err| format!("删除新建文件 {} 失败: {err}", target.display()))
    }
}

fn rollback_written_patch_files(
    workspace_path: &str,
    applied: &[&PlannedPatchWrite],
) -> (usize, Vec<String>) {
    let mut rolled_back = 0;
    let mut failures = Vec::new();
    for entry in applied.iter().rev() {
        match restore_if_unchanged(workspace_path, entry) {
            Ok(()) => rolled_back += 1,
            Err(err) => {
                let backup_note = match entry.before.as_deref() {
                    Some(before) => match dump_rollback_backup(workspace_path, &entry.path, before)
                    {
                        Ok(rel) => format!("（旧内容已备份到 {rel}）"),
                        Err(dump_err) => format!("（旧内容备份也失败: {dump_err}）"),
                    },
                    None => String::new(),
                };
                failures.push(format!("{} 回滚失败: {err}{backup_note}", entry.path));
            }
        }
    }
    (rolled_back, failures)
}

/// 原路径单独保存，不把长路径压平成可能冲突或超出文件名限制的单个组件。
fn dump_rollback_backup(
    workspace_path: &str,
    relative_path: &str,
    content: &str,
) -> Result<String, String> {
    let workspace = crate::shared::canonical_workspace(workspace_path)?;
    let root = ".CodePapr/tool-output";
    std::fs::create_dir_all(workspace.join(root))
        .map_err(|err| format!("创建备份目录失败: {err}"))?;
    let dir_rel = format!(
        "{root}/rollback-failed-{}",
        &crate::shared::unique_id()[..16]
    );
    let dir = workspace.join(&dir_rel);
    // create_dir 是排他的。即使标识符碰巧重复也不能覆盖已有备份。
    std::fs::create_dir(&dir).map_err(|err| format!("创建备份目录失败: {err}"))?;
    crate::shared::write_file_rejecting_symlink(
        &dir.join("source.txt"),
        &workspace,
        relative_path.as_bytes(),
    )?;
    crate::shared::write_file_rejecting_symlink(
        &dir.join("backup"),
        &workspace,
        content.as_bytes(),
    )?;
    Ok(format!("{dir_rel}/backup"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelled_patch_rolls_back_every_published_file_and_skips_the_rest() {
        let ws = crate::test_helpers::TestWorkspace::new("cancel-during-commit");
        let cancelled = AtomicBool::new(false);
        let planned = ["first", "second", "third"].map(|name| {
            std::fs::write(ws.file_path(name), "original").unwrap();
            PlannedPatchWrite {
                path: name.to_string(),
                before: Some("original".into()),
                after: "changed".into(),
            }
        });
        let error = commit_with_verifier(
            &ws.workspace_arg(),
            &planned,
            Some(&cancelled),
            |root, path, expected| {
                assert_ne!(path, "third");
                if path == "second" {
                    cancelled.store(true, Ordering::SeqCst);
                }
                verify_written_text(root, path, expected)
            },
        )
        .unwrap_err();
        assert!(
            error.contains("已取消") && error.contains("回滚前 2"),
            "{error}"
        );
        for file in planned {
            assert_eq!(
                std::fs::read_to_string(ws.file_path(&file.path)).unwrap(),
                "original"
            );
        }
    }

    #[test]
    fn patch_does_not_overwrite_a_file_edited_after_planning() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-pending-user-edit");
        let planned = ["first", "second"].map(|name| {
            std::fs::write(ws.file_path(name), "original").unwrap();
            PlannedPatchWrite {
                path: name.to_owned(),
                before: Some("original".to_owned()),
                after: "patched".to_owned(),
            }
        });
        let result = commit_with_verifier(
            &ws.workspace_arg(),
            &planned,
            None,
            |root, path, expected| {
                if path == "first" {
                    std::fs::write(ws.file_path("second"), "manual save").unwrap();
                }
                verify_written_text(root, path, expected)
            },
        );
        assert!(result.is_err());
        assert_eq!(
            std::fs::read_to_string(ws.file_path("first")).unwrap(),
            "original"
        );
        assert_eq!(
            std::fs::read_to_string(ws.file_path("second")).unwrap(),
            "manual save"
        );
    }

    #[test]
    fn verification_checks_the_end_of_utf16_files() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-verify-utf16");
        let original = "x".repeat(20_000);
        let save = |text: &str| {
            let bytes: Vec<_> = std::iter::once(0xfeffu16)
                .chain(text.encode_utf16())
                .flat_map(u16::to_le_bytes)
                .collect();
            std::fs::write(ws.file_path("wide.txt"), bytes).unwrap();
        };
        save(&original);
        assert_eq!(
            verify_written_text(&ws.workspace_arg(), "wide.txt", &original),
            Ok(None)
        );
        save(&format!("{original}unexpected"));
        assert!(verify_written_text(&ws.workspace_arg(), "wide.txt", &original).is_err());
    }

    #[test]
    fn post_write_conflict_preserves_user_edits_and_both_originals() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-recovery");
        let planned = ["first", "last"].map(|name| {
            std::fs::write(ws.file_path(name), name).unwrap();
            PlannedPatchWrite {
                path: name.to_owned(),
                before: Some(name.to_owned()),
                after: "patched".to_owned(),
            }
        });
        let error = commit_with_verifier(
            &ws.workspace_arg(),
            &planned,
            None,
            |root, path, expected| {
                if path == "last" {
                    std::fs::write(ws.file_path("first"), "manual save").unwrap();
                    std::fs::write(ws.file_path("last"), "cloud save").unwrap();
                }
                verify_written_text(root, path, expected)
            },
        )
        .unwrap_err();
        assert_eq!(
            std::fs::read_to_string(ws.file_path("first")).unwrap(),
            "manual save"
        );
        assert_eq!(
            std::fs::read_to_string(ws.file_path("last")).unwrap(),
            "cloud save"
        );
        let mut sources = Vec::new();
        for backup in std::fs::read_dir(ws.file_path(".CodePapr/tool-output")).unwrap() {
            let dir = backup.unwrap().path();
            let path = std::fs::read_to_string(dir.join("source.txt")).unwrap();
            assert_eq!(std::fs::read_to_string(dir.join("backup")).unwrap(), path);
            assert!(error.contains(&path));
            assert!(error.contains(&dir.file_name().unwrap().to_string_lossy().to_string()));
            sources.push(path);
        }
        sources.sort();
        assert_eq!(sources, ["first", "last"]);
    }

    // ──── Phase 2：多文件 patch 写盘原子性（对齐 TS #25 回滚语义） ────

    #[test]
    fn multi_patch_all_success_writes_every_file() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-patch-ok");
        std::fs::write(ws.file_path("a.txt"), "AAA\n").unwrap();
        std::fs::write(ws.file_path("b.txt"), "BBB\n").unwrap();
        let planned = vec![
            PlannedPatchWrite {
                path: "a.txt".to_string(),
                before: Some("AAA\n".to_string()),
                after: "AAA-new\n".to_string(),
            },
            PlannedPatchWrite {
                path: "b.txt".to_string(),
                before: Some("BBB\n".to_string()),
                after: "BBB-new\n".to_string(),
            },
        ];
        let results = commit_planned_patch_writes(&ws.workspace_arg(), &planned, None).unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(
            std::fs::read_to_string(ws.file_path("a.txt")).unwrap(),
            "AAA-new\n"
        );
        assert_eq!(
            std::fs::read_to_string(ws.file_path("b.txt")).unwrap(),
            "BBB-new\n"
        );
    }

    #[test]
    fn multi_patch_write_failure_rolls_back_earlier_files() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-patch-rollback");
        std::fs::write(ws.file_path("a.txt"), "AAA\n").unwrap();
        // 目标是一个目录：临时文件 rename 到目录必然失败（EISDIR），
        // 且失败发生在第一个文件已落盘之后——正是旧实现留部分应用状态的窗口。
        std::fs::create_dir(ws.file_path("blocked-dir")).unwrap();
        let planned = vec![
            PlannedPatchWrite {
                path: "a.txt".to_string(),
                before: Some("AAA\n".to_string()),
                after: "AAA-new\n".to_string(),
            },
            PlannedPatchWrite {
                path: "blocked-dir".to_string(),
                before: Some(String::new()),
                after: "never\n".to_string(),
            },
        ];
        let err = commit_planned_patch_writes(&ws.workspace_arg(), &planned, None).unwrap_err();
        assert!(err.contains("patch 第 2/2 个文件 (blocked-dir)"), "{err}");
        assert!(err.contains("已自动回滚前 1 个文件"), "{err}");
        // 可定位/可行动：错误含失败原因（IO 报错原文）
        assert!(err.contains("写入文件") || err.contains("失败"), "{err}");
        // a.txt 必须恢复写前内容
        assert_eq!(
            std::fs::read_to_string(ws.file_path("a.txt")).unwrap(),
            "AAA\n"
        );
    }

    #[test]
    fn multi_patch_rollback_deletes_files_created_in_the_batch() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-patch-newfile");
        std::fs::create_dir(ws.file_path("blocked-dir")).unwrap();
        let planned = vec![
            PlannedPatchWrite {
                path: "new.txt".to_string(),
                before: None, // 防御分支：batch 内新建（patch 正常流程读不到即报错，不会走到）
                after: "brand new\n".to_string(),
            },
            PlannedPatchWrite {
                path: "blocked-dir".to_string(),
                before: Some(String::new()),
                after: "never\n".to_string(),
            },
        ];
        let err = commit_planned_patch_writes(&ws.workspace_arg(), &planned, None).unwrap_err();
        assert!(err.contains("已自动回滚前 1 个文件"), "{err}");
        assert!(
            !ws.file_path("new.txt").exists(),
            "批内新建文件必须在回滚时删除"
        );
    }

    #[test]
    fn rollback_backups_retain_each_source_without_flattened_path_collisions() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-backup-alias");
        let first = dump_rollback_backup(&ws.workspace_arg(), "a/b_c", "one").unwrap();
        let second = dump_rollback_backup(&ws.workspace_arg(), "a_b/c", "two").unwrap();
        let third = dump_rollback_backup(&ws.workspace_arg(), "a/b_c", "three").unwrap();
        assert_ne!(first, second);
        assert_ne!(first, third);
        let long = format!("{}notes.txt", "nested/".repeat(50));
        let fourth = dump_rollback_backup(&ws.workspace_arg(), &long, "four").unwrap();
        for (relative, original, expected) in [
            (first, "a/b_c", "one"),
            (second, "a_b/c", "two"),
            (third, "a/b_c", "three"),
            (fourth, long.as_str(), "four"),
        ] {
            let file = ws.file_path(&relative);
            assert_eq!(
                std::fs::read_to_string(file.with_file_name("source.txt")).unwrap(),
                original
            );
            let read =
                workspace_fs::read::read_artifact_impl(ws.workspace_arg(), relative, None, None)
                    .unwrap();
            assert_eq!(read.content, expected);
        }
    }

    #[test]
    fn rollback_backup_dump_is_readable_and_cannot_escape() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-patch-backup");
        let rel =
            dump_rollback_backup(&ws.workspace_arg(), "../evil/deep:file.txt", "keep me").unwrap();
        assert!(
            rel.starts_with(".CodePapr/tool-output/rollback-failed-"),
            "{rel}"
        );
        // 原路径只在 source.txt 中，备份必须落在 tool-output 单层目录内。
        assert!(!rel.contains('/') || rel.matches('/').count() == 3, "{rel}");
        let dumped = std::fs::read_to_string(ws.file_path(&rel)).unwrap();
        assert_eq!(dumped, "keep me");
        let dots = dump_rollback_backup(&ws.workspace_arg(), "..", "x").unwrap();
        assert!(dots.ends_with("/backup"), "{dots}");
        assert!(ws.file_path(&dots).exists());
    }
}
