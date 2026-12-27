#![forbid(unsafe_code)]

pub mod branch;
pub mod commit;
pub mod diff;
pub mod log;
pub(crate) mod publish;
pub mod restore_files;
mod scope;
#[cfg(test)]
mod scope_tests;
pub mod stage;
pub mod status;

use crate::snapshot::types::GitOperationResult;
use git2::Repository;
use std::path::{Component, Path, PathBuf};

fn operation_result(action: &str, result: Result<String, String>) -> GitOperationResult {
    GitOperationResult {
        ok: result.is_ok(),
        action: action.into(),
        message: result.unwrap_or_else(|message| message),
        backup_ref: None,
    }
}

fn pathspec_touches_codepapr(pathspec: &str) -> bool {
    pathspec
        .split(['/', '\\'])
        .any(|part| part.eq_ignore_ascii_case(".codepapr"))
}

pub(crate) fn validate_pathspecs(pathspecs: &[String]) -> Result<(), String> {
    for path in pathspecs {
        if path.trim().is_empty() || path.contains('\0') {
            return Err("pathspecs 必须由有效的非空路径组成".into());
        }
        if pathspec_touches_codepapr(path) {
            return Err(format!(
                "{path} 位于 .CodePapr 运行时目录内，不允许执行此 Git 操作"
            ));
        }
    }
    Ok(())
}

/// Normalize an already validated file selection without interpreting glob
/// characters or resolving symlinks. A selected file may have been deleted.
pub(crate) fn literal_path(spec: &str) -> Result<PathBuf, String> {
    let mut relative = PathBuf::new();
    for part in Path::new(spec).components() {
        match part {
            Component::Normal(name) => relative.push(name),
            Component::CurDir => (),
            _ => return Err(format!("Git 需要工作区内的相对路径: {spec}")),
        }
    }
    if relative.as_os_str().is_empty() {
        return Err(format!("请选择具体文件或目录: {spec}"));
    }
    Ok(crate::snapshot::ignore_resolver::git_relative_path(&relative))
}

/// Only an omitted selection may default to the whole workspace.
pub(crate) fn requested_paths(paths: Option<Vec<String>>) -> Result<Vec<String>, String> {
    let Some(paths) = paths else {
        return Ok(Vec::new());
    };
    if paths.is_empty() {
        return Err("pathspecs 必须是非空字符串数组".into());
    }
    validate_pathspecs(&paths)?;
    Ok(paths)
}

pub(crate) fn open_repo(workspace: &Path) -> Result<Repository, String> {
    if crate::snapshot::shadow::exists(workspace)? {
        crate::snapshot::shadow::open(workspace)
    } else {
        discover(workspace).map(|(repo, _)| repo)
    }
}

fn discover(workspace: &Path) -> Result<(Repository, Option<std::fs::File>), String> {
    use crate::snapshot::shadow;
    // Initialization and repair briefly leave the shadow directory absent.
    // A command during that interval must not fall through to the user's Git.
    let lease = shadow::access::read(workspace)?;
    if lease.is_some() && shadow::exists(workspace)? {
        return Err(shadow::access::BUSY.into());
    }
    // Do not create a shadow lock or clean up another Git client's locks.
    let repo = Repository::discover(workspace).map_err(|e| format!("open repo: {}", e.message()))?;
    Ok((repo, lease))
}

/// 校验 git 引用（分支名、tag、SHA、HEAD 等），作为纵深防御。
/// 对齐 TS 侧 `assertValidGitReference`：拒绝空、以 `-` 开头、含空白、
/// 含控制字符（<=0x1f 或 ==0x7f）的输入。
pub(crate) fn validate_git_ref(value: &str, field_name: &str) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("{} 必须是非空字符串", field_name));
    }
    if trimmed.starts_with('-') {
        return Err(format!("非法 {}: {} (不能以 - 开头)", field_name, value));
    }
    if trimmed
        .chars()
        .any(|c| c.is_whitespace() || (c as u32) < 0x20 || (c as u32) == 0x7f)
    {
        return Err(format!("非法 {}: {}", field_name, value));
    }
    Ok(())
}

pub(crate) fn ensure_signature(repo: &Repository) -> Result<git2::Signature<'static>, String> {
    if let Ok(sig) = repo.signature() {
        return Ok(sig);
    }
    let config = repo
        .config()
        .map_err(|e| format!("config: {}", e.message()))?;
    // Use a fallback for this commit only. The user may be working in a
    // subdirectory of an existing repository with no local identity set.
    let name = config.get_string("user.name").unwrap_or_else(|_| "CodePapr".into());
    let email = config.get_string("user.email").unwrap_or_else(|_| "codepapr@local".into());
    git2::Signature::now(&name, &email).map_err(|e| format!("signature: {}", e.message()))
}
