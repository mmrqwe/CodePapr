use serde_json::Value;

pub(super) fn search_query(name: &str, args: &Value) -> Result<String, String> {
    let keys: &[&str] = if name == "workspace_search_text" {
        &["query", "pattern"]
    } else {
        &["query"]
    };
    // Spaces are significant in literal searches and anchored expressions.
    keys.iter()
        .find_map(|key| args.get(*key)?.as_str().filter(|s| !s.trim().is_empty()))
        .map(str::to_owned)
        .ok_or_else(|| "query 必须是非空字符串".into())
}

pub(crate) fn glob_to_regex(glob: &str) -> String {
    let mut pattern = String::from("^");
    let chars: Vec<char> = glob.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '*' {
            if chars.get(i + 1) == Some(&'*') {
                i += 1;
                if chars.get(i + 1) == Some(&'/') {
                    i += 1;
                    pattern.push_str("(.*/)?");
                } else {
                    pattern.push_str(".*");
                }
            } else {
                pattern.push_str("[^/]*");
            }
        } else if ch == '?' {
            pattern.push_str("[^/]");
        } else if ".+^${}()|[]\\".contains(ch) {
            pattern.push('\\');
            pattern.push(ch);
        } else {
            pattern.push(ch);
        }
        i += 1;
    }
    pattern.push('$');
    pattern
}

pub(crate) fn require_path(args: &Value) -> Result<String, String> {
    if let Some(path) = extract_path(args, false)? {
        return Ok(path);
    }
    // 区分「参数缺失」与「传了错误类型」：后者给出实际类型，便于模型自纠。
    const PATH_KEYS: [&str; 8] = [
        "relativePath",
        "path",
        "filePath",
        "file_path",
        "imagePath",
        "image_path",
        "file",
        "src",
    ];
    for key in PATH_KEYS {
        match args.get(key) {
            None | Some(Value::Null) | Some(Value::String(_)) => continue,
            Some(value) => {
                let type_name = match value {
                    Value::Bool(_) => "boolean",
                    Value::Number(_) => "number",
                    Value::Array(_) => "array",
                    Value::Object(_) => "object",
                    _ => "unknown",
                };
                return Err(format!(
                    "{key} 必须是非空字符串（实际类型: {type_name}），请传入文件的相对路径，如 \"src/main.ts\"",
                ));
            }
        }
    }
    Err("缺少路径参数：需要文件的相对路径（relativePath），如 \"src/main.ts\"".to_string())
}

pub(super) fn extract_path(args: &Value, _required: bool) -> Result<Option<String>, String> {
    for key in [
        "relativePath",
        "path",
        "filePath",
        "file_path",
        "imagePath",
        "image_path",
        "file",
        "src",
    ] {
        if let Some(value) = arg_string(args, &[key]) {
            return Ok(Some(value));
        }
    }
    Ok(None)
}

pub(super) fn arg_string(args: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(value) = args.get(*key).and_then(Value::as_str) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

pub(super) fn arg_string_req(args: &Value, keys: &[&str]) -> Result<String, String> {
    arg_string(args, keys).ok_or_else(|| format!("{} 必须是字符串", keys[0]))
}

pub(super) fn arg_bool(args: &Value, key: &str) -> Option<bool> {
    args.get(key).and_then(Value::as_bool)
}

pub(super) fn arg_usize(args: &Value, key: &str) -> Option<usize> {
    args.get(key).and_then(Value::as_u64).map(|n| n as usize)
}

pub(super) fn arg_u64(args: &Value, key: &str) -> Option<u64> {
    args.get(key).and_then(Value::as_u64)
}

pub(super) fn arg_u32(args: &Value, key: &str) -> Option<u32> {
    u32::try_from(args.get(key)?.as_u64()?).ok()
}

pub(super) fn arg_u8(args: &Value, key: &str) -> Option<u8> {
    args.get(key).and_then(|value| {
        value
            .as_u64()
            .or_else(|| value.as_f64().map(|n| n as u64))
            .map(|n| n.min(255) as u8)
    })
}

pub(super) fn arg_string_vec(args: &Value, key: &str) -> Option<Vec<String>> {
    args.get(key).and_then(Value::as_array).map(|items| {
        items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()
    })
}
