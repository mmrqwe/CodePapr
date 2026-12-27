use super::super::{executable_name, node::SERVERS};
use super::{Discovery, Family, Located, LspInventory};

/// 只读清点已捆绑/缓存/系统上的 LSP 组件，不启动任何语言服务器。
pub fn collect_lsp_inventory() -> LspInventory {
    let tools = Discovery::new();
    let clangd_exe = executable_name("clangd");
    let rust_analyzer_exe = executable_name("rust-analyzer");
    let gopls_exe = executable_name("gopls");
    let sqls_exe = executable_name("sqls");
    let marksman_exe = executable_name("marksman");
    let sourcekit_exe = executable_name("sourcekit-lsp");

    let mut families: Vec<_> = SERVERS
        .iter()
        .map(|server| {
            tools.family(Family {
                id: server.languages[0],
                label: server.label,
                languages: server.languages,
                path: &["node-packages", "node_modules", server.package],
                commands: &[server.command],
                tool_label: if server.package == "pyright" {
                    "pyright"
                } else {
                    server.command
                },
                runtime: Some("node-packages"),
                include_size: false,
            })
        })
        .collect();
    families.extend([
        tools.family(Family {
            id: "csharp",
            label: "C#",
            languages: &["csharp"],
            path: &["csharp-ls"],
            commands: &["csharp-ls"],
            tool_label: "csharp-ls / CodePapr.CSharp.Analyzer",
            runtime: Some("dotnet-sdk"),
            include_size: true,
        }),
        tools.family(Family {
            id: "java",
            label: "Java",
            languages: &["java"],
            path: &["java", "jdtls"],
            commands: &["jdtls"],
            tool_label: "jdtls",
            runtime: Some("java-jre"),
            include_size: true,
        }),
        tools.family(Family {
            id: "cpp",
            label: "C / C++",
            languages: &["c", "cpp"],
            path: &["clangd", clangd_exe.as_str()],
            commands: &["clangd"],
            tool_label: "clangd",
            runtime: None,
            include_size: true,
        }),
        tools.family(Family {
            id: "rust",
            label: "Rust",
            languages: &["rust"],
            path: &["rust-analyzer", rust_analyzer_exe.as_str()],
            commands: &["rust-analyzer"],
            tool_label: "rust-analyzer",
            runtime: None,
            include_size: true,
        }),
        tools.family(Family {
            id: "go",
            label: "Go",
            languages: &["go"],
            path: &["gopls", gopls_exe.as_str()],
            commands: &["gopls"],
            tool_label: "gopls",
            runtime: None,
            include_size: true,
        }),
        tools.family(Family {
            id: "swift",
            label: "Swift",
            languages: &["swift"],
            path: &["sourcekit-lsp", sourcekit_exe.as_str()],
            commands: &["sourcekit-lsp"],
            tool_label: "sourcekit-lsp",
            runtime: None,
            include_size: false,
        }),
        tools.family(Family {
            id: "sql",
            label: "SQL",
            languages: &["sql"],
            path: &["sqls", sqls_exe.as_str()],
            commands: &["sqls"],
            tool_label: "sqls",
            runtime: None,
            include_size: true,
        }),
        tools.family(Family {
            id: "markdown",
            label: "Markdown",
            languages: &["markdown"],
            path: &["marksman", marksman_exe.as_str()],
            commands: &["marksman"],
            tool_label: "marksman",
            runtime: None,
            include_size: true,
        }),
    ]);

    if let Some(family) = families
        .iter_mut()
        .find(|family| family.family_id == "csharp" && !family.available)
    {
        if let Some(entry) = tools.binary_folder("csharp-analyzer", "CodePapr.CSharp.Analyzer") {
            let fallback = Located::managed(entry, true);
            family.available = true;
            family.origin = fallback.origin.into();
            family.path = Some(fallback.path.to_string_lossy().into_owned());
            family.size_bytes = fallback.bytes;
            family.uses_runtime = None;
        }
    }

    let node_ids: Vec<_> = SERVERS.iter().map(|server| server.languages[0]).collect();
    let runtimes = vec![
        tools.runtime(
            "node-runtime",
            "Node.js runtime",
            &node_ids,
            &["node-runtime"],
        ),
        tools.runtime(
            "node-packages",
            "Node language packages",
            &node_ids,
            &["node-packages"],
        ),
        tools.runtime("dotnet-sdk", ".NET SDK", &["csharp"], &["dotnet-sdk"]),
        tools.runtime("java-jre", "Java runtime", &["java"], &["java", "jre"]),
    ];

    LspInventory { families, runtimes }
}
