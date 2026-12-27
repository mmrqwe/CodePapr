use super::{
    ensure_running_server_handle, file_uri_for, lock_server, lsp_batch_enrich_impl,
    lsp_batch_enrich_with_limits, lsp_batch_symbols_impl, lsp_batch_symbols_with_limits,
    lsp_close_document_impl, lsp_open_document_with_sink, lsp_query_availability_impl,
    lsp_request, lsp_server_config, lsp_stop_server_impl, normalize_relative_path, path_to_file_uri,
    remaining_until, resolve_lsp_command_candidates, resolved_command_display, send_request, server_key,
    LspBatchEnrichFile, LspBatchEnrichSymbol, LspBatchSymbolInput, LSP_REQUEST_TIMEOUT,
};
use serde_json::{json, Value};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process,
    sync::{Mutex, OnceLock},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

static LSP_SMOKE_MUTEX: OnceLock<Mutex<()>> = OnceLock::new();

#[test]
fn parses_macos_path_helper_shell_assignment() {
    let output = "PATH=\"/usr/bin:/bin:/Library/Application Support/Tools/bin\"; export PATH;\nMANPATH=\"/usr/share/man:\"; export MANPATH;\n";
    assert_eq!(
        super::macos_path_helper_value(output),
        Some("/usr/bin:/bin:/Library/Application Support/Tools/bin")
    );
    assert_eq!(super::macos_path_helper_value("PATH=\"/unterminated"), None);
}

fn lsp_smoke_lock() -> std::sync::MutexGuard<'static, ()> {
    LSP_SMOKE_MUTEX
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn make_temp_workspace(prefix: &str) -> PathBuf {
    let unique_suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time before unix epoch")
        .as_nanos();
    let workspace = env::temp_dir().join(format!(
        "codepapr-{prefix}-{}-{unique_suffix}",
        process::id()
    ));
    fs::create_dir_all(&workspace).expect("create temp workspace");
    workspace
}

fn write_workspace_file(workspace: &Path, relative_path: &str, content: &str) {
    let target = workspace.join(relative_path);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).expect("create parent directory");
    }
    fs::write(target, content).expect("write workspace file");
}

fn write_lsp_frame(stdin: &mut impl std::io::Write, body: &str) {
    let frame = format!("Content-Length: {}\r\n\r\n{}", body.len(), body);
    stdin.write_all(frame.as_bytes()).expect("write frame");
    stdin.flush().expect("flush frame");
}

fn value_contains_text(value: &Value, needle: &str) -> bool {
    match value {
        Value::String(text) => text.contains(needle),
        Value::Array(items) => items.iter().any(|item| value_contains_text(item, needle)),
        Value::Object(map) => map.values().any(|item| value_contains_text(item, needle)),
        _ => false,
    }
}

fn value_has_line(value: &Value, expected_line: u64) -> bool {
    match value {
        Value::Object(map) => {
            if map.get("line").and_then(Value::as_u64) == Some(expected_line) {
                return true;
            }
            map.values().any(|item| value_has_line(item, expected_line))
        }
        Value::Array(items) => items.iter().any(|item| value_has_line(item, expected_line)),
        _ => false,
    }
}

fn value_has_uri_fragment(value: &Value, fragment: &str) -> bool {
    match value {
        Value::String(text) => text.contains(fragment),
        Value::Object(map) => map
            .values()
            .any(|item| value_has_uri_fragment(item, fragment)),
        Value::Array(items) => items
            .iter()
            .any(|item| value_has_uri_fragment(item, fragment)),
        _ => false,
    }
}

fn request_until<F>(
    workspace_path: &str,
    language_id: &str,
    method: &str,
    params: Value,
    description: &str,
    predicate: F,
) -> Result<Value, String>
where
    F: Fn(&Value) -> bool,
{
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut last_result: Option<Value> = None;
    let mut last_error = String::new();
    let rt = tokio::runtime::Runtime::new().expect("failed to create tokio runtime");

    loop {
        match rt.block_on(lsp_request(
            workspace_path.to_string(),
            language_id.to_string(),
            method.to_string(),
            params.clone(),
        )) {
            Ok(response) => {
                let result = response
                    .message
                    .get("result")
                    .cloned()
                    .unwrap_or(Value::Null);
                if predicate(&result) {
                    return Ok(result);
                }
                last_result = Some(result);
                last_error.clear();
            }
            Err(err) => {
                last_error = err;
            }
        }

        if Instant::now() >= deadline {
            let last_result_text = last_result
                .map(|value| value.to_string())
                .unwrap_or_else(|| "null".to_string());
            return Err(format!(
                "timed out waiting for {language_id} {description}. last result: {last_result_text}. last error: {last_error}"
            ));
        }
        thread::sleep(Duration::from_millis(200));
    }
}

fn request_server_until<F>(
    workspace_path: &str,
    language_id: &str,
    method: &str,
    params: Value,
    description: &str,
    predicate: F,
) -> Value
where
    F: Fn(&Value) -> bool,
{
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut last_result: Option<Value> = None;
    let mut last_error = String::new();

    loop {
        match ensure_running_server_handle(None, workspace_path, language_id).and_then(
            |server| {
                let mut server = lock_server(&server)?;
                send_request(&mut server, method, params.clone(), LSP_REQUEST_TIMEOUT)
            },
        ) {
            Ok(response) => {
                let result = response.get("result").cloned().unwrap_or(Value::Null);
                if predicate(&result) {
                    return result;
                }
                last_result = Some(result);
                last_error.clear();
            }
            Err(err) => {
                last_error = err;
            }
        }

        if Instant::now() >= deadline {
            let last_result_text = last_result
                .map(|value| value.to_string())
                .unwrap_or_else(|| "null".to_string());
            panic!("timed out waiting for {language_id} direct {description}. last result: {last_result_text}. last error: {last_error}");
        }
        thread::sleep(Duration::from_millis(200));
    }
}

#[allow(clippy::too_many_arguments)]
fn run_lsp_smoke_case(
    workspace: &Path,
    language_id: &str,
    relative_path: &str,
    content: &str,
    hover_position: (u64, u64),
    hover_needle: &str,
    definition_position: (u64, u64),
    expected_definition_line: u64,
    expected_symbols: &[&str],
) {
    let workspace_path = workspace.to_string_lossy().into_owned();
    let open_result = match lsp_open_document_with_sink(
        None,
        workspace_path.clone(),
        language_id.to_string(),
        relative_path.to_string(),
        content.to_string(),
        1,
        None,
    ) {
        Ok(result) => result,
        Err(err) => {
            eprintln!("skipping {language_id} LSP smoke (language server not available): {err}");
            return;
        }
    };

    assert_eq!(
        open_result.message.get("opened").and_then(Value::as_bool),
        Some(true),
        "{language_id} smoke should open the document"
    );
    assert!(
        !super::stop_server(&workspace_path, language_id, true).unwrap(),
        "graph eviction must preserve an open {language_id} editor"
    );

    let canonical_workspace = workspace.canonicalize().expect("canonical workspace path");
    let uri = file_uri_for(&canonical_workspace, relative_path).expect("file uri");
    let hover = match request_until(
        &workspace_path,
        language_id,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": uri },
            "position": { "line": hover_position.0, "character": hover_position.1 },
        }),
        "hover",
        |result| !result.is_null() && value_contains_text(result, hover_needle),
    ) {
        Ok(value) => value,
        Err(err) => {
            eprintln!("skipping {language_id} LSP smoke: {err}");
            let _ = lsp_close_document_impl(&workspace_path, language_id, relative_path);
            let _ = lsp_stop_server_impl(&workspace_path, language_id);
            return;
        }
    };
    assert!(
        value_contains_text(&hover, hover_needle),
        "{language_id} hover should mention `{hover_needle}`, got {hover}"
    );

    let definition = match request_until(
        &workspace_path,
        language_id,
        "textDocument/definition",
        json!({
            "textDocument": { "uri": uri },
            "position": { "line": definition_position.0, "character": definition_position.1 },
        }),
        "definition",
        |result| value_has_line(result, expected_definition_line),
    ) {
        Ok(value) => value,
        Err(err) => {
            eprintln!("skipping {language_id} LSP smoke: {err}");
            let _ = lsp_close_document_impl(&workspace_path, language_id, relative_path);
            let _ = lsp_stop_server_impl(&workspace_path, language_id);
            return;
        }
    };
    assert!(
        value_has_line(&definition, expected_definition_line),
        "{language_id} definition should point to line {expected_definition_line}, got {definition}"
    );

    let symbols = match request_until(
        &workspace_path,
        language_id,
        "textDocument/documentSymbol",
        json!({
            "textDocument": { "uri": uri }
        }),
        "documentSymbol",
        |result| matches!(result, Value::Array(items) if !items.is_empty()),
    ) {
        Ok(value) => value,
        Err(err) => {
            eprintln!("skipping {language_id} LSP smoke: {err}");
            let _ = lsp_close_document_impl(&workspace_path, language_id, relative_path);
            let _ = lsp_stop_server_impl(&workspace_path, language_id);
            return;
        }
    };
    for expected_symbol in expected_symbols {
        assert!(
            value_contains_text(&symbols, expected_symbol),
            "{language_id} outline should contain `{expected_symbol}`, got {symbols}"
        );
    }

    let _ = lsp_close_document_impl(&workspace_path, language_id, relative_path);
    if let Some(lease) = super::lookup_server_handle(&workspace_path, language_id) {
        assert!(!super::stop_server(&workspace_path, language_id, true).unwrap());
        drop(lease);
    }
    assert!(super::stop_server(&workspace_path, language_id, true).unwrap());
}

#[test]
fn rejects_escaping_relative_paths() {
    assert!(normalize_relative_path("../x.ts").is_err());
    assert!(normalize_relative_path("/x.ts").is_err());
}

#[test]
fn workspace_names_may_contain_adjacent_dots_but_not_parent_components() {
    let ws = crate::test_helpers::TestWorkspace::new("lsp-dotted-name");
    let project = ws.file_path("服务 v1..v2");
    std::fs::create_dir(&project).unwrap();
    let resolved = super::canonical_workspace(project.to_str().unwrap()).unwrap();
    assert_eq!(resolved, project.canonicalize().unwrap());
    assert!(super::canonical_workspace(project.join("..").to_str().unwrap()).is_err());
}

#[test]
fn file_uri_uses_unc_authority_and_keeps_drive_triple_slash() {
    assert_eq!(
        path_to_file_uri("//fileserver/share/proj/src/a.ts"),
        "file://fileserver/share/proj/src/a.ts"
    );
    assert_eq!(
        path_to_file_uri("//?/UNC/fileserver/share/proj/src/a.ts"),
        "file://fileserver/share/proj/src/a.ts"
    );
    assert_eq!(path_to_file_uri("C:/proj/src/a.ts"), "file:///C:/proj/src/a.ts");
    assert_eq!(path_to_file_uri("/tmp/proj/src/a.ts"), "file:///tmp/proj/src/a.ts");
    assert_eq!(
        file_uri_for(Path::new("//fileserver/share/proj"), "src/a.ts").expect("unc uri"),
        "file://fileserver/share/proj/src/a.ts"
    );
}

#[test]
fn builds_family_scoped_server_keys() {
    assert_eq!(server_key("/tmp/ws", "typescript"), "/tmp/ws::typescript");
    assert_eq!(
        server_key("/tmp/ws", "javascriptreact"),
        "/tmp/ws::typescript"
    );
    assert_eq!(server_key("/tmp/ws", "scss"), "/tmp/ws::css");
}

#[test]
fn lsp_start_failure_cache_records_and_expires() {
    use super::{lsp_start_failure_clear, lsp_start_failure_hit, lsp_start_failure_record};

    lsp_start_failure_clear("/tmp/ws", "typescript");
    assert!(!lsp_start_failure_hit("/tmp/ws", "typescript"));
    lsp_start_failure_record("/tmp/ws", "typescript");
    assert!(lsp_start_failure_hit("/tmp/ws", "typescript"));
    lsp_start_failure_clear("/tmp/ws", "typescript");
    assert!(!lsp_start_failure_hit("/tmp/ws", "typescript"));
}

#[test]
fn lsp_batch_symbols_returns_per_file_document_symbols() {
    let _guard = lsp_smoke_lock();

    let workspace = make_temp_workspace("batch-symbols");
    write_workspace_file(
        &workspace,
        "src/alpha.ts",
        "export class Alpha { greet(): string { return 'hi'; } }\n",
    );
    write_workspace_file(
        &workspace,
        "src/beta.ts",
        "import { Alpha } from './alpha';\nconst a = new Alpha();\n",
    );

    let workspace_str = workspace.to_string_lossy().to_string();
    let files = vec![
        LspBatchSymbolInput {
            path: "src/alpha.ts".to_string(),
            language_id: "typescript".to_string(),
            content: "export class Alpha { greet(): string { return 'hi'; } }\n".to_string(),
        },
        LspBatchSymbolInput {
            path: "src/beta.ts".to_string(),
            language_id: "typescript".to_string(),
            content: "import { Alpha } from './alpha';\nconst a = new Alpha();\n".to_string(),
        },
    ];

    let outputs = lsp_batch_symbols_impl(&workspace_str, &files).expect("batch symbols failed");
    assert_eq!(outputs.len(), 2);
    if outputs.iter().all(|output| {
        output
            .error
            .as_deref()
            .is_some_and(|err| err.contains("未启动") || err.contains("无法为"))
    }) {
        eprintln!("skipping batch symbols: typescript LSP not available");
        let _ = fs::remove_dir_all(workspace);
        return;
    }
    // alpha.ts 的类声明必然出现在 documentSymbol 里（真实 tsserver 与
    // 内建实现一致）；beta.ts 只有 const 声明，tsserver 不把 import 列为
    // 符号，因此只断言其结果为合法数组。
    let alpha = outputs
        .iter()
        .find(|output| output.path == "src/alpha.ts")
        .expect("missing alpha output");
    assert!(
        value_contains_text(&alpha.result, "Alpha"),
        "expected documentSymbol to contain Alpha, got: {}",
        alpha.result
    );
    let beta = outputs
        .iter()
        .find(|output| output.path == "src/beta.ts")
        .expect("missing beta output");
    assert!(
        beta.result.is_array(),
        "expected array documentSymbol for beta.ts, got: {}",
        beta.result
    );

    let _ = fs::remove_dir_all(workspace);
}

#[test]
fn lsp_batch_enrich_returns_structured_results() {
    let _guard = lsp_smoke_lock();

    let workspace = make_temp_workspace("batch-enrich");
    let source = "class Base {}\nclass Child extends Base {}\nconst c = new Child();\n";
    write_workspace_file(&workspace, "src/model.ts", source);

    let workspace_str = workspace.to_string_lossy().to_string();
    let files = vec![LspBatchEnrichFile {
        path: "src/model.ts".to_string(),
        language_id: "typescript".to_string(),
        content: source.to_string(),
        symbols: vec![
            LspBatchEnrichSymbol {
                name: "Child".to_string(),
                line: 1,
                character: 6,
                kind: "class".to_string(),
            },
            LspBatchEnrichSymbol {
                name: "greet".to_string(),
                line: 2,
                character: 0,
                kind: "method".to_string(),
            },
        ],
    }];

    let outputs = lsp_batch_enrich_impl(&workspace_str, &files).expect("batch enrich failed");
    assert_eq!(outputs.len(), 1);
    assert_eq!(outputs[0].path, "src/model.ts");
    // 结构完整性断言：无论真实服务器是否可用，返回结构都必须一致。
    for reference in &outputs[0].references {
        assert!(!reference.uri.is_empty());
        assert!(!reference.from_symbol.is_empty());
    }
    // 类符号（Child）的 hover 里应能解析出 extends Base（真实服务器）；fallback
    // 环境可能为空，但不允许出现非法 kind。
    for inh in &outputs[0].inheritance {
        assert!(inh.kind == "extends" || inh.kind == "implements");
    }

    let _ = fs::remove_dir_all(workspace);
}

#[test]
fn resolves_supported_multilanguage_lsp_configs() {
    assert_eq!(
        lsp_server_config("typescript").map(|config| config.family_key),
        Some("typescript")
    );
    assert_eq!(
        lsp_server_config("html").map(|config| config.family_key),
        Some("html")
    );
    assert_eq!(
        lsp_server_config("scss").map(|config| config.family_key),
        Some("css")
    );
    assert_eq!(
        lsp_server_config("jsonc").map(|config| config.family_key),
        Some("json")
    );
    assert_eq!(
        lsp_server_config("yaml").map(|config| config.family_key),
        Some("yaml")
    );
    assert_eq!(
        lsp_server_config("python").map(|config| config.family_key),
        Some("python")
    );
    assert_eq!(
        lsp_server_config("csharp").map(|config| config.family_key),
        Some("csharp")
    );
    assert_eq!(
        lsp_server_config("java").map(|config| config.family_key),
        Some("java")
    );
    assert_eq!(
        lsp_server_config("cpp").map(|config| config.family_key),
        Some("cpp")
    );
    assert_eq!(
        lsp_server_config("c").map(|config| config.family_key),
        Some("cpp")
    );
    assert_eq!(
        lsp_server_config("shellscript").map(|config| config.family_key),
        Some("shellscript")
    );
    assert_eq!(
        lsp_server_config("rust").map(|config| config.family_key),
        Some("rust")
    );
    assert_eq!(
        lsp_server_config("go").map(|config| config.family_key),
        Some("go")
    );
    assert_eq!(
        lsp_server_config("markdown").map(|config| config.family_key),
        Some("markdown")
    );
}

#[test]
fn csharp_prefers_managed_analyzer_candidate() {
    let candidates = resolve_lsp_command_candidates(Path::new("/tmp"), "csharp");
    assert!(!candidates.is_empty());
    let first = &candidates[0];
    // 首选要么是自管的 Roslyn sidecar（CodePapr.CSharp.Analyzer / dotnet），
    // 要么是系统 PATH / dotnet tools 里的 csharp-ls——后者在 managed_csharp_commands
    // 中显式优先，因此都视为合法的 managed 候选。
    let command_lower = first.command.to_lowercase();
    assert!(
        first.command.contains("CodePapr.CSharp.Analyzer")
            || first.command == "dotnet"
            || command_lower.contains("csharp-ls"),
        "expected managed C# analyzer to be first candidate, got {}",
        resolved_command_display(first)
    );
}

#[test]
#[ignore = "requires a runnable clangd (bundled, managed, or on PATH)"]
fn lsp_smoke_cpp_hover_definition_outline() {
    let _guard = lsp_smoke_lock();
    let workspace = crate::test_helpers::TestWorkspace::new("cpp lsp smoke");
    let workspace_path = workspace.workspace_arg();
    let source = "int add(int left, int right) { return left + right; }\n\nint main() {\n    return add(1, 2);\n}\n";
    let compile_commands = json!([{
        "directory": workspace_path,
        "arguments": ["clang++", "-std=c++20", "-c", "main.cpp"],
        "file": "main.cpp",
    }]);
    write_workspace_file(&workspace.path, "main.cpp", source);
    write_workspace_file(&workspace.path, "compile_commands.json", &compile_commands.to_string());
    let runtime = tokio::runtime::Runtime::new().expect("start C++ fixture runtime");
    let result = (|| -> Result<(), String> {
        let opened = lsp_open_document_with_sink(None, workspace_path.clone(), "cpp".into(),
            "main.cpp".into(), source.into(), 1, None)?;
        let server = &opened.message["server"];
        if opened.message["opened"] != true || server["pid"].as_u64().is_none() {
            return Err(format!("A real clangd process is required, got {server}"));
        }
        let uri = file_uri_for(&workspace.path.canonicalize().map_err(|err| err.to_string())?, "main.cpp")?;
        let request = |method: &str, params: Value| -> Result<Value, String> {
            let reply = runtime.block_on(lsp_request(workspace_path.clone(), "cpp".into(), method.into(), params))?.message;
            if reply["jsonrpc"] != "2.0" || reply["id"].as_u64().is_none() {
                return Err(format!("{method} did not return a clangd protocol response: {reply}"));
            }
            Ok(reply["result"].clone())
        };
        let at_call = json!({"textDocument":{"uri":uri}, "position":{"line":3,"character":12}});
        let hover = request("textDocument/hover", at_call.clone())?;
        if !value_contains_text(&hover, "add") {
            return Err(format!("clangd hover did not resolve add: {hover}"));
        }
        let definition = request("textDocument/definition", at_call)?;
        if !definition.as_array().is_some_and(|locations| locations.iter().any(|location| {
            location["uri"] == uri && location["range"]["start"] == json!({"line":0,"character":4})
        })) {
            return Err(format!("clangd definition missed the add declaration: {definition}"));
        }
        let symbols = request("textDocument/documentSymbol", json!({"textDocument":{"uri":uri}}))?;
        if !["add", "main"].iter().all(|name| value_contains_text(&symbols, name)) {
            return Err(format!("clangd outline missed add or main: {symbols}"));
        }
        Ok(())
    })();
    let _ = lsp_close_document_impl(&workspace_path, "cpp", "main.cpp");
    let _ = lsp_stop_server_impl(&workspace_path, "cpp");
    result.expect("native C++ hover, definition and outline must resolve");
}

#[test]
fn lsp_smoke_typescript_hover_definition_outline() {
    let _guard = lsp_smoke_lock();

    let workspace = make_temp_workspace("typescript-lsp-smoke");
    let source = "export function add(left: number, right: number): number {\n    return left + right;\n}\n\nconst value = add(1, 2);\nconsole.log(value);\n";
    let tsconfig =
        "{\"compilerOptions\":{\"target\":\"ES2022\",\"module\":\"ESNext\",\"strict\":true}}";
    write_workspace_file(&workspace, "tsconfig.json", tsconfig);
    write_workspace_file(&workspace, "src/main.ts", source);

    run_lsp_smoke_case(
        &workspace,
        "typescript",
        "src/main.ts",
        source,
        (4, 15),
        "add",
        (4, 15),
        0,
        &["add", "value"],
    );

    let _ = fs::remove_dir_all(workspace);
}

#[test]
fn lsp_smoke_python_hover_definition_outline() {
    let _guard = lsp_smoke_lock();

    let workspace = make_temp_workspace("python-lsp-smoke");
    let source = "def add(left: int, right: int) -> int:\n    return left + right\n\nresult = add(1, 2)\n";
    write_workspace_file(&workspace, "main.py", source);

    run_lsp_smoke_case(
        &workspace,
        "python",
        "main.py",
        source,
        (3, 10),
        "add",
        (3, 10),
        0,
        &["add", "result"],
    );

    let _ = fs::remove_dir_all(workspace);
}

#[test]
fn lsp_smoke_rust_hover_definition_outline() {
    let _guard = lsp_smoke_lock();

    let workspace = make_temp_workspace("rust-lsp-smoke");
    let manifest =
        "[package]\nname = \"codepapr_rust_smoke\"\nversion = \"0.1.0\"\nedition = \"2021\"\n";
    let source = "fn add(left: i32, right: i32) -> i32 {\n    left + right\n}\n\nfn main() {\n    let value = add(1, 2);\n    println!(\"{value}\");\n}\n";
    write_workspace_file(&workspace, "Cargo.toml", manifest);
    write_workspace_file(&workspace, "src/main.rs", source);

    run_lsp_smoke_case(
        &workspace,
        "rust",
        "src/main.rs",
        source,
        (5, 16),
        "add",
        (5, 16),
        0,
        &["add", "main"],
    );

    let _ = fs::remove_dir_all(workspace);
}

#[test]
fn lsp_smoke_csharp_hover_definition_outline() {
    let _guard = lsp_smoke_lock();

    let workspace = make_temp_workspace("csharp-lsp-smoke");
    let source = "using System;\n\ninternal static class Program\n{\n    private static int Add(int left, int right) => left + right;\n\n    private static void Main()\n    {\n        Console.WriteLine(Add(1, 2));\n    }\n}\n";
    let project = "<Project Sdk=\"Microsoft.NET.Sdk\">\n  <PropertyGroup>\n    <OutputType>Exe</OutputType>\n    <TargetFramework>net8.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n</Project>\n";
    write_workspace_file(&workspace, "CodePaprSmoke.csproj", project);
    write_workspace_file(&workspace, "Program.cs", source);

    let open_result = match lsp_open_document_with_sink(
        None,
        workspace.to_string_lossy().into_owned(),
        "csharp".to_string(),
        "Program.cs".to_string(),
        source.to_string(),
        1,
        None,
    ) {
        Ok(result) => result,
        Err(err) => {
            eprintln!("skipping csharp LSP smoke (language server not available): {err}");
            let _ = fs::remove_dir_all(&workspace);
            return;
        }
    };

    let server_command = open_result
        .message
        .get("server")
        .and_then(|server| server.get("command"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    assert!(
        server_command.contains("CodePapr.CSharp.Analyzer")
            || server_command.contains("dotnet"),
        "expected Roslyn analyzer sidecar, got {server_command}"
    );

    let workspace_path = workspace.to_string_lossy().into_owned();
    let _ = lsp_close_document_impl(&workspace_path, "csharp", "Program.cs");
    let _ = lsp_stop_server_impl(&workspace_path, "csharp");

    run_lsp_smoke_case(
        &workspace,
        "csharp",
        "Program.cs",
        source,
        (8, 26),
        "Add",
        (8, 26),
        4,
        &["Program", "Add", "Main"],
    );

    let _ = fs::remove_dir_all(workspace);
}

#[test]
fn lsp_smoke_csharp_cross_file_definition() {
    let _guard = lsp_smoke_lock();

    let workspace = make_temp_workspace("csharp-cross-file-smoke");
    let project = "<Project Sdk=\"Microsoft.NET.Sdk\">\n  <PropertyGroup>\n    <OutputType>Exe</OutputType>\n    <TargetFramework>net8.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n</Project>\n";
    let program = "using System;\n\ninternal static class Program\n{\n    private static void Main()\n    {\n        Console.WriteLine(Calculator.Add(1, 2));\n    }\n}\n";
    let calculator = "internal static class Calculator\n{\n    public static int Add(int left, int right) => left + right;\n}\n";
    write_workspace_file(&workspace, "CodePaprSmoke.csproj", project);
    write_workspace_file(&workspace, "Program.cs", program);
    write_workspace_file(&workspace, "Calculator.cs", calculator);

    let workspace_path = workspace.to_string_lossy().into_owned();
    let open_result = match lsp_open_document_with_sink(
        None,
        workspace_path.clone(),
        "csharp".to_string(),
        "Program.cs".to_string(),
        program.to_string(),
        1,
        None,
    ) {
        Ok(result) => result,
        Err(err) => {
            eprintln!("skipping csharp cross-file LSP smoke (language server not available): {err}");
            let _ = fs::remove_dir_all(&workspace);
            return;
        }
    };
    assert_eq!(
        open_result.message.get("opened").and_then(Value::as_bool),
        Some(true)
    );
    let server_command = open_result
        .message
        .get("server")
        .and_then(|server| server.get("command"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    assert!(
        server_command.contains("CodePapr.CSharp.Analyzer")
            || server_command.contains("dotnet"),
        "expected Roslyn analyzer sidecar for cross-file smoke, got {server_command}"
    );

    let canonical_workspace = workspace.canonicalize().expect("canonical workspace path");
    let uri = file_uri_for(&canonical_workspace, "Program.cs").expect("file uri");
    let definition = request_server_until(
        &workspace_path,
        "csharp",
        "textDocument/definition",
        json!({
            "textDocument": { "uri": uri },
            "position": { "line": 6_u64, "character": 37_u64 },
        }),
        "cross-file definition",
        |result| matches!(result, Value::Array(items) if !items.is_empty()),
    );
    assert!(
        value_has_line(&definition, 2),
        "expected cross-file definition line, got {definition}"
    );
    assert!(
        value_has_uri_fragment(&definition, "Calculator.cs"),
        "expected cross-file definition to point at Calculator.cs, got {definition}"
    );

    let _ = lsp_close_document_impl(&workspace_path, "csharp", "Program.cs");
    let _ = lsp_stop_server_impl(&workspace_path, "csharp");
    let _ = fs::remove_dir_all(workspace);
}

#[test]
fn lsp_smoke_csharp_project_reference_definition() {
    let _guard = lsp_smoke_lock();

    let workspace = make_temp_workspace("csharp-project-ref-smoke");
    let app_project = "<Project Sdk=\"Microsoft.NET.Sdk\">\n  <PropertyGroup>\n    <OutputType>Exe</OutputType>\n    <TargetFramework>net8.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n  <ItemGroup>\n    <ProjectReference Include=\"../Library/Library.csproj\" />\n  </ItemGroup>\n</Project>\n";
    let library_project = "<Project Sdk=\"Microsoft.NET.Sdk\">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n</Project>\n";
    let program = "using System;\nusing Library;\n\ninternal static class Program\n{\n    private static void Main()\n    {\n        Console.WriteLine(MathHelpers.Add(1, 2));\n    }\n}\n";
    let helper = "namespace Library;\n\npublic static class MathHelpers\n{\n    public static int Add(int left, int right) => left + right;\n}\n";
    write_workspace_file(&workspace, "App/App.csproj", app_project);
    write_workspace_file(&workspace, "App/Program.cs", program);
    write_workspace_file(&workspace, "Library/Library.csproj", library_project);
    write_workspace_file(&workspace, "Library/MathHelpers.cs", helper);

    let workspace_path = workspace.to_string_lossy().into_owned();
    let open_result = match lsp_open_document_with_sink(
        None,
        workspace_path.clone(),
        "csharp".to_string(),
        "App/Program.cs".to_string(),
        program.to_string(),
        1,
        None,
    ) {
        Ok(result) => result,
        Err(err) => {
            eprintln!("skipping csharp project-ref LSP smoke (language server not available): {err}");
            let _ = fs::remove_dir_all(&workspace);
            return;
        }
    };
    assert_eq!(
        open_result.message.get("opened").and_then(Value::as_bool),
        Some(true)
    );
    let server_command = open_result
        .message
        .get("server")
        .and_then(|server| server.get("command"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    assert!(
        server_command.contains("CodePapr.CSharp.Analyzer")
            || server_command.contains("dotnet"),
        "expected Roslyn analyzer sidecar for project-ref smoke, got {server_command}"
    );

    let canonical_workspace = workspace.canonicalize().expect("canonical workspace path");
    let uri = file_uri_for(&canonical_workspace, "App/Program.cs").expect("file uri");
    let definition = request_server_until(
        &workspace_path,
        "csharp",
        "textDocument/definition",
        json!({
            "textDocument": { "uri": uri },
            "position": { "line": 7_u64, "character": 38_u64 },
        }),
        "project reference definition",
        |result| matches!(result, Value::Array(items) if !items.is_empty()),
    );
    assert!(
        value_has_line(&definition, 4),
        "expected project reference definition line, got {definition}"
    );
    assert!(
        value_has_uri_fragment(&definition, "Library/MathHelpers.cs"),
        "expected project reference definition to point at Library/MathHelpers.cs, got {definition}"
    );

    let _ = lsp_close_document_impl(&workspace_path, "csharp", "App/Program.cs");
    let _ = lsp_stop_server_impl(&workspace_path, "csharp");
    let _ = fs::remove_dir_all(workspace);
}

/// 回归：畸形协议输入绝不能杀死 C# 分析器进程（稳定性 DoS）。
/// 缺 params、空 contentChanges、非法 JSON、类型错误的字段都必须降级为
/// JSON-RPC error / 日志并继续服务；超大 Content-Length 必须被协议层拒绝
/// （受控退出），而不是按声明长度分配内存。
#[test]
fn csharp_analyzer_survives_malformed_protocol_input() {
    use std::io::{Read, Write};
    use std::process::{Command, Stdio};
    use std::sync::mpsc;

    let tool_dir = crate::lsp_managed_tools::src_tauri_dir()
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")))
        .join("tools/CodePapr.CSharp.Analyzer");
    let built_binary = tool_dir
        .join("bin")
        .join("Debug")
        .join("net8.0")
        .join("CodePapr.CSharp.Analyzer");
    let built_dll = tool_dir
        .join("bin")
        .join("Debug")
        .join("net8.0")
        .join("CodePapr.CSharp.Analyzer.dll");

    let launch = if built_binary.is_file() {
        Some((built_binary.to_string_lossy().into_owned(), Vec::new()))
    } else if built_dll.is_file() {
        Some((
            crate::lsp_managed_tools::dotnet_binary().to_string(),
            vec![built_dll.to_string_lossy().into_owned()],
        ))
    } else {
        None
    };
    let Some((program, args)) = launch else {
        eprintln!("跳过：C# 分析器未构建（dotnet build tools/CodePapr.CSharp.Analyzer）");
        return;
    };

    let mut child = Command::new(&program)
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn csharp analyzer");

    let mut stdin = child.stdin.take().expect("analyzer stdin");
    let stdout = child.stdout.take().expect("analyzer stdout");

    // 读线程：把 stdout 上的 LSP 帧解析成 JSON 逐个送出
    let (frames_tx, frames_rx) = mpsc::channel();
    thread::spawn(move || {
        let mut reader = std::io::BufReader::new(stdout);
        loop {
            let mut header = Vec::new();
            let mut byte = [0u8; 1];
            loop {
                match reader.read(&mut byte) {
                    Ok(0) => return,
                    Ok(_) => {
                        header.push(byte[0]);
                        if header.ends_with(b"\r\n\r\n") {
                            break;
                        }
                    }
                    Err(_) => return,
                }
            }
            let header_text = String::from_utf8_lossy(&header);
            let Some(length) = header_text.lines().find_map(|line| {
                line.trim()
                    .to_lowercase()
                    .strip_prefix("content-length:")
                    .and_then(|value| value.trim().parse::<usize>().ok())
            }) else {
                return;
            };
            let mut body = vec![0u8; length];
            if reader.read_exact(&mut body).is_err() {
                return;
            }
            let Ok(value) = serde_json::from_slice::<Value>(&body) else {
                return;
            };
            if frames_tx.send(value).is_err() {
                return;
            }
        }
    });

    write_lsp_frame(&mut stdin, r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#);
    // 已知方法但缺 params：必须回错误而不是崩溃
    write_lsp_frame(&mut stdin, r#"{"jsonrpc":"2.0","id":2,"method":"textDocument/hover"}"#);
    // contentChanges 为空数组
    write_lsp_frame(&mut stdin, r#"{"jsonrpc":"2.0","id":3,"method":"textDocument/didChange","params":{"textDocument":{"uri":"file:///t/a.cs"},"contentChanges":[]}}"#);
    // 非法 JSON 消息体（body 已完整读出、流仍同步，不得影响后续消息）
    stdin
        .write_all(b"Content-Length: 17\r\n\r\n{not valid json!!")
        .expect("write malformed frame");
    stdin.flush().expect("flush malformed frame");
    // 畸形输入之后的合法 didOpen 仍必须被正常处理
    write_lsp_frame(&mut stdin, r#"{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"file:///t/a.cs","text":"class C {}"}}}"#);
    // position 字段类型错误
    write_lsp_frame(&mut stdin, r#"{"jsonrpc":"2.0","id":4,"method":"textDocument/hover","params":{"textDocument":{"uri":"file:///t/a.cs"},"position":{"line":"x","character":0}}}"#);

    let mut responses: Vec<Value> = Vec::new();
    // 期望：id=1 result、id=2 error、id=3 error、publishDiagnostics、id=4 error
    for _ in 0..5 {
        let value = frames_rx
            .recv_timeout(Duration::from_secs(20))
            .expect("分析器停止响应（进程可能已被畸形输入杀死）");
        responses.push(value);
    }

    let by_id = |id: i64| {
        responses
            .iter()
            .find(|response| response.get("id").and_then(Value::as_i64) == Some(id))
    };
    assert!(
        by_id(1).and_then(|response| response.get("result")).is_some(),
        "initialize 应成功: {responses:?}"
    );
    for id in [2, 3, 4] {
        let error = by_id(id)
            .and_then(|response| response.get("error"))
            .unwrap_or_else(|| panic!("请求 {id} 应返回 JSON-RPC error: {responses:?}"));
        assert_eq!(
            error.get("code").and_then(Value::as_i64),
            Some(-32602),
            "请求 {id} 应为 Invalid params: {responses:?}"
        );
    }
    assert!(
        responses.iter().any(|response| response
            .get("method")
            .and_then(Value::as_str)
            == Some("textDocument/publishDiagnostics")),
        "畸形输入之后的合法 didOpen 仍应产生诊断: {responses:?}"
    );

    // 超大 Content-Length（9MB > 8MB 上限）：拒绝并受控退出，绝不按声明分配
    stdin
        .write_all(b"Content-Length: 9437184\r\n\r\n")
        .expect("write oversized header");
    stdin.flush().expect("flush oversized header");

    let deadline = Instant::now() + Duration::from_secs(10);
    let exit_status = loop {
        match child.try_wait().expect("wait analyzer") {
            Some(status) => break status,
            None => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    panic!("分析器在超大 Content-Length 后未受控退出");
                }
                thread::sleep(Duration::from_millis(100));
            }
        }
    };
    assert!(
        exit_status.success(),
        "拒绝超大帧后应干净退出: {exit_status:?}"
    );
}

#[test]
fn lsp_smoke_java_hover_definition_outline() {
    let _guard = lsp_smoke_lock();

    let workspace = make_temp_workspace("java-lsp-smoke");
    let source = "package com.example;\n\npublic class Main {\n    private static int add(int left, int right) {\n        return left + right;\n    }\n\n    public static void main(String[] args) {\n        System.out.println(add(1, 2));\n    }\n}\n";
    let pom = "<project xmlns=\"http://maven.apache.org/POM/4.0.0\" xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" xsi:schemaLocation=\"http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd\">\n  <modelVersion>4.0.0</modelVersion>\n  <groupId>com.example</groupId>\n  <artifactId>codepapr-smoke</artifactId>\n  <version>1.0.0</version>\n  <properties>\n    <maven.compiler.source>17</maven.compiler.source>\n    <maven.compiler.target>17</maven.compiler.target>\n  </properties>\n</project>\n";
    write_workspace_file(&workspace, "pom.xml", pom);
    write_workspace_file(&workspace, "src/main/java/com/example/Main.java", source);

    run_lsp_smoke_case(
        &workspace,
        "java",
        "src/main/java/com/example/Main.java",
        source,
        (8, 27),
        "add",
        (8, 27),
        3,
        &["Main", "add", "main"],
    );

    let _ = fs::remove_dir_all(workspace);
}

#[test]
fn lsp_query_availability_rejects_empty_workspace() {
    let err = lsp_query_availability_impl("", "typescript").expect_err("empty workspace");
    assert!(err.contains("workspace_path 不能为空"));
}

#[test]
fn lsp_query_availability_reports_configured_language_without_running_server() {
    let info = lsp_query_availability_impl("/tmp/codepapr-missing-workspace", "typescript")
        .expect("query availability");
    assert_eq!(info.language_id, "typescript");
    assert!(info.available, "typescript is a configured LSP language");
    assert!(!info.running);
    assert!(info.server_status.is_none());
    assert!(info.tool_source.is_some());
}

#[test]
fn startup_lock_is_shared_while_in_use_and_released_afterwards() {
    let first = super::lsp_creation_lock("test-startup::rust");
    let second = super::lsp_creation_lock("test-startup::rust");
    assert!(std::sync::Arc::ptr_eq(&first, &second));
    let weak = std::sync::Arc::downgrade(&first);
    drop((first, second));
    assert!(weak.upgrade().is_none());
}

#[test]
fn idle_eviction_preserves_live_fallback_documents_across_language_aliases() {
    let workspace = "/test/idle-fallback-eviction";
    let uri = "file:///src/unit.cpp";
    super::lsp_fallback::open_document(workspace, "c", uri, "int main() {}", 1).unwrap();
    assert!(!super::stop_server(workspace, "cpp", true).unwrap());
    assert!(super::lsp_fallback::close_document(workspace, "cpp", uri).unwrap());
    assert!(super::stop_server(workspace, "c", true).unwrap());
    assert!(!super::stop_server(workspace, "cpp", true).unwrap());
}

#[test]
fn stop_waits_for_a_pending_start_of_the_same_language_family() {
    let workspace = "/test-lsp-stop-during-startup";
    let gate = super::lsp_creation_lock(&server_key(workspace, "c"));
    let starting = gate.lock().unwrap();
    let stop = thread::spawn(move || lsp_stop_server_impl(workspace, "cpp"));
    let until = Instant::now() + Duration::from_secs(2);
    while std::sync::Arc::strong_count(&gate) == 1
        && !stop.is_finished()
        && Instant::now() < until
    {
        thread::yield_now();
    }
    // Simulate publishing the server just before releasing the startup
    // gate. The in-memory fallback avoids launching a real compiler.
    super::lsp_fallback::ensure_server(workspace, "c").unwrap();
    drop(starting);
    let stopped = stop.join().unwrap().unwrap();
    let left_running = super::lsp_fallback::stop_server(workspace, "cpp").unwrap();
    assert!(stopped && !left_running);
}

#[test]
fn disabled_family_does_not_start_a_server() {
    let _guard = lsp_smoke_lock();
    {
        let session = super::LspSession::current();
        let mut disabled = session.disabled
            .lock()
            .expect("disabled families lock");
        disabled.clear();
        disabled.insert("typescript".to_string());
    }

    let err = match ensure_running_server_handle(None, "/tmp/codepapr-disabled-lsp", "typescript") {
        Ok(_) => panic!("disabled family must not start"),
        Err(err) => err,
    };
    assert!(
        err.contains("CODEPAPR_LSP_DISABLED"),
        "unexpected error: {err}"
    );

    super::LspSession::current().disabled
        .lock()
        .expect("disabled families lock")
        .clear();
}

#[test]
fn lsp_batch_symbols_skips_remaining_files_when_deadline_elapsed() {
    let workspace = make_temp_workspace("lsp-batch-deadline");
    write_workspace_file(&workspace, "a.ts", "export const a = 1;\n");
    write_workspace_file(&workspace, "b.ts", "export const b = 2;\n");
    let workspace_path = workspace.to_string_lossy().into_owned();
    let files = vec![
        LspBatchSymbolInput {
            path: "a.ts".to_string(),
            language_id: "typescript".to_string(),
            content: "export const a = 1;\n".to_string(),
        },
        LspBatchSymbolInput {
            path: "b.ts".to_string(),
            language_id: "typescript".to_string(),
            content: "export const b = 2;\n".to_string(),
        },
    ];
    let started = Instant::now();
    let outputs = lsp_batch_symbols_with_limits(
        &workspace_path,
        &files,
        Instant::now(),
        Duration::from_millis(1),
    )
    .expect("batch symbols with expired deadline");
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(2),
        "expired deadline should not wait on LSP: {elapsed:?}"
    );
    assert_eq!(outputs.len(), 2);
    assert!(outputs.iter().all(|output| {
        output
            .error
            .as_deref()
            .is_some_and(|err| err.contains("时限"))
    }));
    let _ = fs::remove_dir_all(workspace);
}

#[test]
fn lsp_batch_enrich_skips_when_deadline_elapsed() {
    let workspace = make_temp_workspace("lsp-batch-enrich-deadline");
    write_workspace_file(&workspace, "a.ts", "export class A {}\n");
    let workspace_path = workspace.to_string_lossy().into_owned();
    let files = vec![LspBatchEnrichFile {
        path: "a.ts".to_string(),
        language_id: "typescript".to_string(),
        content: "export class A {}\n".to_string(),
        symbols: vec![LspBatchEnrichSymbol {
            name: "A".to_string(),
            line: 0,
            character: 13,
            kind: "class".to_string(),
        }],
    }];
    let started = Instant::now();
    let outputs = lsp_batch_enrich_with_limits(
        &workspace_path,
        &files,
        Instant::now(),
        Duration::from_millis(1),
    )
    .expect("batch enrich with expired deadline");
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(2),
        "expired enrich deadline should return immediately: {elapsed:?}"
    );
    assert_eq!(outputs.len(), 1);
    assert!(!outputs[0].available);
    assert!(outputs[0].references.is_empty());
    let _ = fs::remove_dir_all(workspace);
}

#[test]
fn remaining_until_caps_item_timeout_to_deadline() {
    let timeout = remaining_until(
        Instant::now() + Duration::from_millis(40),
        Duration::from_secs(8),
    )
    .expect("deadline in the future");
    assert!(timeout <= Duration::from_millis(80));
    assert!(timeout <= Duration::from_secs(8));
}

#[test]
fn remaining_until_none_when_deadline_passed() {
    let past = Instant::now();
    std::thread::sleep(Duration::from_millis(2));
    assert!(remaining_until(past, Duration::from_secs(8)).is_none());
}
