use super::arguments::arg_string_req;
use super::{HostedOutcome, RuntimeSkillEntry, RuntimeToolContext};
use crate::workspace_fs;
use serde_json::{json, Value};
use std::collections::HashMap;

pub(super) fn dispatch_skill(
    ctx: &RuntimeToolContext,
    args: &Value,
) -> Result<HostedOutcome, String> {
    let name = arg_string_req(args, &["name"])?;
    if !is_safe_skill_id(&name) {
        return Err("name 只能包含安全的 skill 路径片段".to_string());
    }
    let relative_path = resolve_skill_file_path(&ctx.workspace_path, &name)
        .ok_or_else(|| format!("Skill 不存在: {name}"))?;
    // 停用的 Skill 对 Agent 完全不可见：报「不存在」而非「已停用」，
    // 避免把停用状态（即文件的存在性）泄漏给模型。
    if !skill_available_to_load(&name, &ctx.skill_catalog)
        || !skill_available_to_load(&relative_path, &ctx.skill_catalog)
    {
        return Err(format!("Skill 不存在: {name}"));
    }
    let result = workspace_fs::read::read_text_file_impl(
        ctx.workspace_path.clone(),
        relative_path.clone(),
        Some(500_000),
        None,
        None,
        None,
        None,
    )?;
    let skill_root = skill_root_from_path(&relative_path);
    Ok(HostedOutcome {
        result: Ok(json!({
            "path": result.path,
            "content": result.content,
            "bytes": result.bytes,
            "startLine": result.start_line,
            "endLine": result.end_line,
            "totalLines": result.total_lines,
            "truncatedByRange": result.truncated_by_range,
            "truncatedByBytes": result.truncated_by_bytes,
            "locationLine": result.location_line,
            "locationColumn": result.location_column,
            "skillPath": relative_path,
            "skillRoot": skill_root,
        })),
        mutated: Vec::new(),
    })
}

fn is_safe_skill_id(name: &str) -> bool {
    !name.is_empty()
        && !name.contains("..")
        && name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '/' | '-'))
}

fn is_resource_nested_skill_id(skill_id: &str) -> bool {
    let segments: Vec<&str> = skill_id
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    if segments.is_empty() {
        return true;
    }
    for (index, segment) in segments.iter().enumerate() {
        let lower = segment.to_ascii_lowercase();
        if !matches!(
            lower.as_str(),
            "agents" | "references" | "templates" | "commands" | "scripts"
        ) {
            continue;
        }
        if index == 0 && segments.len() == 1 {
            continue;
        }
        return true;
    }
    false
}

fn collect_skill_entry_refs(
    entries: &[workspace_fs::types::FileEntry],
) -> Vec<(String, String, String)> {
    let mut refs: HashMap<String, (String, String)> = HashMap::new();
    for entry in entries {
        if entry.is_dir {
            continue;
        }
        let normalized = entry.path.replace('\\', "/");
        let Some(rest) = normalized.strip_prefix(".CodePapr/skills/") else {
            continue;
        };
        if rest.is_empty() || rest.ends_with('/') {
            continue;
        }
        let rest_lower = rest.to_ascii_lowercase();
        if let Some(prefix) = rest_lower.strip_suffix("/skill.md") {
            let skill_id = rest[..prefix.len()].to_string();
            if is_resource_nested_skill_id(&skill_id) {
                continue;
            }
            let display = skill_id
                .split('/')
                .filter(|part| !part.is_empty())
                .next_back()
                .unwrap_or(&skill_id)
                .to_string();
            refs.insert(skill_id, (display, normalized));
            continue;
        }
        if !rest.contains('/') && rest_lower.ends_with(".md") {
            let skill_id = rest[..rest.len() - 3].to_string();
            refs.entry(skill_id.clone())
                .or_insert_with(|| (skill_id, normalized));
        }
    }
    refs.into_iter()
        .map(|(id, (display, path))| (id, display, path))
        .collect()
}

fn resolve_skill_file_path(workspace_path: &str, name: &str) -> Option<String> {
    if !is_safe_skill_id(name) {
        return None;
    }
    let listed = workspace_fs::list::list_workspace_files_impl(
        workspace_path.to_string(),
        Some(".CodePapr/skills".to_string()),
        Some(10),
        Some(true),
    )
    .ok()?;
    let entries = collect_skill_entry_refs(&listed.entries);
    if let Some((_, _, path)) = entries.iter().find(|(id, _, _)| id == name) {
        return Some(path.clone());
    }
    let matches: Vec<_> = entries
        .iter()
        .filter(|(id, display, _)| {
            display == name
                || id.split('/').filter(|part| !part.is_empty()).next_back() == Some(name)
        })
        .collect();
    if matches.len() == 1 {
        Some(matches[0].2.clone())
    } else {
        None
    }
}

fn skill_root_from_path(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    let lower = normalized.to_ascii_lowercase();
    if let Some(stripped) = lower.strip_suffix("/skill.md") {
        return normalized[..stripped.len()].to_string();
    }
    if let Some(stripped) = lower.strip_suffix(".md") {
        return normalized[..stripped.len()].to_string();
    }
    normalized
}

pub(super) fn skill_available_to_load(needle: &str, catalog: &[RuntimeSkillEntry]) -> bool {
    let needle = needle.trim();
    if needle.is_empty() {
        return false;
    }
    let matched: Vec<&RuntimeSkillEntry> = catalog
        .iter()
        .filter(|skill| {
            skill_catalog_name(skill) == needle
                || skill_leaf_name(skill) == needle
                || skill.id == needle
                || skill.display_name == needle
                || skill.name == needle
                || skill.source_path == needle
        })
        .collect();
    // 多个 Skill 共享 name/leaf 时，任一匹配项被停用即拒绝：
    // 不能因为先匹配到同名且启用的条目，就把停用的那份读出来。
    matched.is_empty() || matched.iter().all(|skill| skill.enabled)
}

fn skill_catalog_name(skill: &RuntimeSkillEntry) -> String {
    let id = skill.id.trim();
    if !id.is_empty() {
        return id.to_string();
    }
    let display = skill.display_name.trim();
    if !display.is_empty() {
        return display.to_string();
    }
    skill.name.trim().to_string()
}

fn skill_leaf_name(skill: &RuntimeSkillEntry) -> String {
    let catalog = if !skill.id.is_empty() {
        skill.id.as_str()
    } else if !skill.source_path.is_empty() {
        skill.source_path.as_str()
    } else {
        skill.name.as_str()
    };
    catalog
        .replace('\\', "/")
        .split('/')
        .filter(|part| {
            !part.is_empty() && *part != "SKILL.md" && !part.eq_ignore_ascii_case("skill.md")
        })
        .next_back()
        .unwrap_or(catalog)
        .trim_end_matches(".md")
        .trim_end_matches(".MD")
        .to_string()
}
