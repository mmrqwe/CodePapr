//! Default provider order and declarations for the bundled language grammars.
use super::{
    ast::AstSymbolProvider, lsp::LspSymbolProvider, register_provider, AstLanguageConfig,
    LanguagePatterns, RegexSymbolProvider,
};
use std::{
    collections::HashMap,
    sync::{Arc, OnceLock},
};

pub fn register_default_providers() {
    static REGISTERED: OnceLock<()> = OnceLock::new();
    REGISTERED.get_or_init(|| {
        register_lsp_providers();
        register_ast_providers();
        register_regex_providers();
    });
}

fn register_lsp_providers() {
    let lsp_languages = [
        "typescript",
        "html",
        "css",
        "json",
        "yaml",
        "python",
        "csharp",
        "java",
        "cpp",
        "shellscript",
        "rust",
        "go",
        "swift",
        "sql",
        "markdown",
    ];

    for lang in &lsp_languages {
        let _ = register_provider(Arc::new(LspSymbolProvider::new(lang)));
    }
}

pub(super) fn register_ast_providers() {
    register_ast_with_config(AstLanguageConfig {
        language_id: "typescript",
        language_fn: || tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        import_kinds: &["import_statement"],
        kind_map: &[
            ("class_declaration", 5),
            ("interface_declaration", 11),
            ("enum_declaration", 10),
            ("type_alias_declaration", 5),
            ("function_declaration", 12),
            ("method_definition", 6),
            ("variable_declarator", 13),
            ("lexical_declaration", 13),
        ],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "typescriptreact",
        language_fn: || tree_sitter_typescript::LANGUAGE_TSX.into(),
        import_kinds: &["import_statement"],
        kind_map: &[
            ("class_declaration", 5),
            ("interface_declaration", 11),
            ("enum_declaration", 10),
            ("type_alias_declaration", 5),
            ("function_declaration", 12),
            ("method_definition", 6),
            ("variable_declarator", 13),
            ("lexical_declaration", 13),
        ],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "javascript",
        language_fn: || tree_sitter_javascript::LANGUAGE.into(),
        import_kinds: &["import_statement"],
        kind_map: &[
            ("class_declaration", 5),
            ("function_declaration", 12),
            ("method_definition", 6),
            ("arrow_function", 12),
            ("variable_declarator", 13),
            ("lexical_declaration", 13),
        ],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "python",
        language_fn: || tree_sitter_python::LANGUAGE.into(),
        import_kinds: &["import_statement", "import_from_statement"],
        kind_map: &[
            ("class_definition", 5),
            ("function_definition", 12),
            ("assignment", 13),
        ],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "rust",
        language_fn: || tree_sitter_rust::LANGUAGE.into(),
        import_kinds: &["use_declaration"],
        kind_map: &[
            ("struct_item", 23),
            ("enum_item", 10),
            ("trait_item", 11),
            ("function_signature_item", 6),
            ("function_item", 12),
            ("let_declaration", 13),
            ("const_item", 14),
            ("static_item", 14),
        ],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "java",
        language_fn: || tree_sitter_java::LANGUAGE.into(),
        import_kinds: &["import_declaration"],
        kind_map: &[
            ("class_declaration", 5),
            ("interface_declaration", 11),
            ("enum_declaration", 10),
            ("method_declaration", 6),
            ("constructor_declaration", 9),
            ("field_declaration", 8),
        ],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "go",
        language_fn: || tree_sitter_go::LANGUAGE.into(),
        import_kinds: &["import_declaration"],
        kind_map: &[
            ("type_spec", 5),
            ("function_declaration", 12),
            ("method_declaration", 6),
            ("var_spec", 13),
            ("const_spec", 14),
            ("short_var_declaration", 13),
        ],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "cpp",
        language_fn: || tree_sitter_cpp::LANGUAGE.into(),
        import_kinds: &["preproc_include"],
        kind_map: &[
            ("class_specifier", 5),
            ("struct_specifier", 23),
            ("enum_specifier", 10),
            ("function_definition", 12),
            ("declaration", 13),
            ("field_declaration", 8),
        ],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "shellscript",
        language_fn: || tree_sitter_bash::LANGUAGE.into(),
        import_kinds: &[],
        kind_map: &[("function_definition", 12), ("variable_assignment", 13)],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "php",
        language_fn: || tree_sitter_php::LANGUAGE_PHP_ONLY.into(),
        import_kinds: &["use_declaration", "namespace_use_clause"],
        kind_map: &[
            ("class_declaration", 5),
            ("interface_declaration", 11),
            ("trait_declaration", 5),
            ("enum_declaration", 10),
            ("function_definition", 12),
            ("method_declaration", 6),
            ("property_declaration", 8),
        ],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "csharp",
        language_fn: || tree_sitter_c_sharp::LANGUAGE.into(),
        import_kinds: &["using_directive"],
        kind_map: &[
            ("class_declaration", 5),
            ("interface_declaration", 11),
            ("struct_declaration", 23),
            ("enum_declaration", 10),
            ("method_declaration", 6),
            ("constructor_declaration", 9),
            ("local_function_statement", 12),
            ("field_declaration", 8),
            ("variable_declaration", 13),
        ],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "css",
        language_fn: || tree_sitter_css::LANGUAGE.into(),
        import_kinds: &["import_statement"],
        kind_map: &[],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "html",
        language_fn: || tree_sitter_html::LANGUAGE.into(),
        import_kinds: &[],
        kind_map: &[("element", 5), ("script_element", 5), ("style_element", 5)],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "json",
        language_fn: || tree_sitter_json::LANGUAGE.into(),
        import_kinds: &[],
        kind_map: &[("object", 19), ("pair", 7)],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "ruby",
        language_fn: || tree_sitter_ruby::LANGUAGE.into(),
        import_kinds: &["call"],
        kind_map: &[
            ("class", 5),
            ("module", 2),
            ("method", 6),
            ("singleton_method", 6),
            ("assignment", 13),
        ],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "kotlin",
        language_fn: || tree_sitter_kotlin::LANGUAGE.into(),
        import_kinds: &["import_header"],
        kind_map: &[
            ("class_declaration", 5),
            ("object_declaration", 5),
            ("interface_declaration", 11),
            ("function_declaration", 12),
            ("property_declaration", 7),
        ],
    });

    register_ast_with_config(AstLanguageConfig {
        language_id: "swift",
        language_fn: || tree_sitter_swift::LANGUAGE.into(),
        import_kinds: &["import_declaration"],
        kind_map: &[
            ("class_declaration", 5),
            ("struct_declaration", 23),
            ("enum_declaration", 10),
            ("protocol_declaration", 11),
            ("function_declaration", 12),
            ("init_declaration", 9),
            ("property_declaration", 7),
        ],
    });

    // SQL（tree-sitter-sequel / DerekStride/tree-sitter-sql）：
    // - table/view/function/trigger 等对象名在 object_reference 子节点的 name field 中
    // - create_index 的对象名是语句自身的 field("column")
    // - create_database/create_schema 的对象名是裸 identifier 子节点
    // kind 数值与 regex-sql provider 保持一致（TABLE/VIEW/INDEX=5，FUNCTION/PROCEDURE/TRIGGER=12）。
    register_ast_with_config(AstLanguageConfig {
        language_id: "sql",
        language_fn: || tree_sitter_sql::LANGUAGE.into(),
        import_kinds: &[],
        kind_map: &[
            ("create_table", 5),
            ("create_view", 5),
            ("create_materialized_view", 5),
            ("create_index", 5),
            ("create_function", 12),
            ("create_trigger", 12),
        ],
    });
}

fn register_ast_with_config(config: AstLanguageConfig) {
    let _ = register_provider(Arc::new(AstSymbolProvider::new(config)));
}

pub(super) fn register_regex_providers() {
    let _ = register_provider(Arc::new(RegexSymbolProvider::new(LanguagePatterns {
        language_id: "csharp",
        type_regex: Some(
            r"^\s*(?:\[[^\]]+\]\s*)*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|unsafe|new)\s+)*(class|interface|struct|enum|record)\s+([\p{L}_][\p{L}\p{N}_]*)",
        ),
        callable_regex: Some(
            r"^\s*(?:\[[^\]]+\]\s*)*(?:(?:public|private|protected|internal|static|sealed|abstract|virtual|override|async|extern|unsafe|partial|new)\s+)*(?:<[\p{L}\p{N}_,\s]+>\s*)?(?:[\p{L}_][\p{L}\p{N}_<>,\[\]?.\s]*\s+)?([\p{L}_][\p{L}\p{N}_]*)\s*\(",
        ),
        variable_regex: None,
        import_regex: Some(r"using\s+(?:static\s+)?([\p{L}_][\p{L}\p{N}_.]*)\s*;"),
        kind_map: HashMap::from([
            ("class", 5),
            ("interface", 11),
            ("struct", 23),
            ("enum", 10),
            ("record", 5),
        ]),
    })));

    let _ = register_provider(Arc::new(RegexSymbolProvider::new(LanguagePatterns {
        language_id: "java",
        type_regex: Some(
            r"^\s*(?:(?:public|private|protected|static|final|abstract|sealed|non-sealed)\s+)*(class|interface|enum|record)\s+([\p{L}_][\p{L}\p{N}_]*)",
        ),
        callable_regex: Some(
            r"^\s*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default|strictfp)\s+)*(?:<[\p{L}\p{N}_,\s]+>\s*)?(?:[\p{L}_][\p{L}\p{N}_<>,\[\]?.\s]*\s+)?([\p{L}_][\p{L}\p{N}_]*)\s*\(",
        ),
        variable_regex: None,
        import_regex: Some(r"import\s+(?:static\s+)?([\p{L}_][\p{L}\p{N}_.]*)\s*;"),
        kind_map: HashMap::from([("class", 5), ("interface", 11), ("enum", 10), ("record", 5)]),
    })));

    let _ = register_provider(Arc::new(RegexSymbolProvider::new(LanguagePatterns {
        language_id: "cpp",
        type_regex: Some(
            r"^\s*(?:template\s*<[^>]+>\s*)?(class|struct|enum)\s+([\p{L}_][\p{L}\p{N}_]*)",
        ),
        callable_regex: Some(
            r"^\s*(?:template\s*<[^>]+>\s*)?(?:(?:inline|static|constexpr|virtual|explicit|friend|extern|auto|consteval|constinit)\s+)*(?:[\p{L}_~][\p{L}\p{N}_:<>*&\s,]*\s+)?([\p{L}_~][\p{L}\p{N}_:~]*)\s*\([^;]*\)\s*(?:const\s*)?(?:\{|;)",
        ),
        variable_regex: None,
        import_regex: Some(r#"#include\s+[<"]([^>"]+)[>"]"#),
        kind_map: HashMap::from([("class", 5), ("struct", 23), ("enum", 10)]),
    })));

    let _ = register_provider(Arc::new(RegexSymbolProvider::new(LanguagePatterns {
        language_id: "swift",
        type_regex: Some(
            r"^\s*(?:public\s+|private\s+|internal\s+|fileprivate\s+|open\s+|final\s+)*(class|struct|enum|protocol|extension|actor)\s+(\w+)",
        ),
        callable_regex: Some(
            r"^\s*(?:public\s+|private\s+|internal\s+|fileprivate\s+|open\s+|override\s+|mutating\s+|static\s+|class\s+)*func\s+(\w+)\s*\(",
        ),
        variable_regex: Some(
            r"^\s*(?:public\s+|private\s+|internal\s+|static\s+|lazy\s+)*(?:let|var)\s+(\w+)\s*[:=]",
        ),
        import_regex: Some(r"import\s+(\w+)"),
        kind_map: HashMap::from([
            ("class", 5),
            ("struct", 23),
            ("enum", 10),
            ("protocol", 11),
            ("extension", 5),
            ("actor", 5),
        ]),
    })));

    let _ = register_provider(Arc::new(RegexSymbolProvider::new(LanguagePatterns {
        language_id: "sql",
        type_regex: Some(
            r"(?i)CREATE\s+(TABLE|VIEW|INDEX|FUNCTION|PROCEDURE|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\[?(\w+)\]?|`?(\w+)`?)",
        ),
        callable_regex: None,
        variable_regex: None,
        import_regex: None,
        kind_map: HashMap::from([
            ("TABLE", 5),
            ("VIEW", 5),
            ("INDEX", 5),
            ("FUNCTION", 12),
            ("PROCEDURE", 12),
            ("TRIGGER", 12),
        ]),
    })));

    let _ = register_provider(Arc::new(RegexSymbolProvider::new(LanguagePatterns {
        language_id: "markdown",
        type_regex: Some(r"^(#{1,6})\s+(.+)"),
        callable_regex: None,
        variable_regex: None,
        import_regex: Some(r"\[([^\]]+)\]\(([^)]+)\)"),
        kind_map: HashMap::from([
            ("#", 1),
            ("##", 1),
            ("###", 1),
            ("####", 1),
            ("#####", 1),
            ("######", 1),
        ]),
    })));

    let _ = register_provider(Arc::new(RegexSymbolProvider::new(LanguagePatterns {
        language_id: "ruby",
        type_regex: Some(r"^\s*(class|module)\s+(\w+)"),
        callable_regex: Some(r"^\s*def\s+(?:self\.)?(\w+)"),
        variable_regex: None,
        import_regex: Some(r"require\s+\S+"),
        kind_map: HashMap::from([("class", 5), ("module", 2)]),
    })));

    let _ = register_provider(Arc::new(RegexSymbolProvider::new(LanguagePatterns {
        language_id: "php",
        type_regex: Some(r"^\s*(?:abstract\s+|final\s+)*(class|interface|trait|enum)\s+(\w+)"),
        callable_regex: Some(
            r"^\s*(?:public\s+|private\s+|protected\s+|static\s+|abstract\s+|final\s+)*function\s+(\w+)\s*\(",
        ),
        variable_regex: None,
        import_regex: Some(r"use\s+(\S+)\s*;"),
        kind_map: HashMap::from([("class", 5), ("interface", 11), ("trait", 5), ("enum", 10)]),
    })));

    let _ = register_provider(Arc::new(RegexSymbolProvider::new(LanguagePatterns {
        language_id: "kotlin",
        type_regex: Some(
            r"^\s*(?:public\s+|private\s+|internal\s+|protected\s+|open\s+|abstract\s+|data\s+|sealed\s+|inner\s+)*(class|object|interface|enum)\s+(\w+)",
        ),
        callable_regex: Some(
            r"^\s*(?:public\s+|private\s+|internal\s+|protected\s+|override\s+|open\s+|suspend\s+|tailrec\s+|inline\s+)*fun\s+(\w+)\s*\(",
        ),
        variable_regex: Some(r"^\s*(?:val|var)\s+(\w+)\s*[:=]"),
        import_regex: Some(r"import\s+(\S+)"),
        kind_map: HashMap::from([("class", 5), ("object", 5), ("interface", 11), ("enum", 10)]),
    })));

    let _ = register_provider(Arc::new(RegexSymbolProvider::new(LanguagePatterns {
        language_id: "dart",
        type_regex: Some(
            r"^\s*(?:abstract\s+|sealed\s+|base\s+|final\s+|mixin\s+)*(class|enum|mixin|extension)\s+(\w+)",
        ),
        callable_regex: Some(r"^\s*(?:static\s+|async\s+)?\w+\s+(\w+)\s*\("),
        variable_regex: Some(
            r"^\s*(?:final\s+|const\s+|late\s+|static\s+)*(?:var|int|String|bool|double|num|dynamic)\s+(\w+)\s*[;=]",
        ),
        import_regex: Some(r"import\s+\S+"),
        kind_map: HashMap::from([("class", 5), ("enum", 10), ("mixin", 5), ("extension", 5)]),
    })));

    let _ = register_provider(Arc::new(RegexSymbolProvider::new(LanguagePatterns {
        language_id: "typescript",
        type_regex: Some(r"^\s*(?:export\s+)?(?:abstract\s+)?(class|interface|enum|type)\s+(\w+)"),
        callable_regex: Some(r"^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\("),
        variable_regex: Some(r"^\s*(?:export\s+)?(?:const|let|var)\s+(\w+)\s*[:=]"),
        import_regex: Some(r"import\s+.+\s+from\s+\S+"),
        kind_map: HashMap::from([("class", 5), ("interface", 11), ("enum", 10), ("type", 5)]),
    })));
}
