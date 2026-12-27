//! Normalize grammar-specific declarations to the LSP kinds used by the UI.
use tree_sitter::Node;

fn type_name<'src>(mut node: Node<'_>, content: &'src str) -> Option<&'src str> {
    loop {
        node = match node.kind() {
            "type_identifier" | "identifier" | "primitive_type" => {
                return content.get(node.byte_range())
            }
            "scoped_type_identifier" | "qualified_type" => node.child_by_field_name("name")?,
            "pointer_type" | "parameter_list" => node.named_child(0)?,
            _ => node.child_by_field_name("type")?,
        };
    }
}

pub(super) fn receiver<'src>(node: Node<'_>, content: &'src str) -> Option<&'src str> {
    let ty = match node.kind() {
        "impl_item" => node.child_by_field_name("type")?,
        "method_declaration" => node.child_by_field_name("receiver")?,
        _ => return None,
    };
    type_name(ty, content)
}

fn js_export(node: Node<'_>) -> bool {
    let mut parent = node.parent();
    if parent.is_some_and(|p| matches!(p.kind(), "lexical_declaration" | "variable_declaration")) {
        parent = parent.and_then(|p| p.parent());
    }
    parent.is_some_and(|p| p.kind() == "export_statement")
}

pub(super) fn exported(
    language: &str,
    node: Node<'_>,
    name: &str,
    container: Option<&str>,
    signature: &str,
) -> bool {
    let top_level = container.is_none();
    let has = |word: &str| signature.split_whitespace().any(|token| token == word);
    match language {
        "typescript" | "typescriptreact" | "javascript" | "javascriptreact" => js_export(node),
        "go" => top_level && name.starts_with(char::is_uppercase),
        "python" => top_level && (!name.starts_with('_') || name.starts_with("__")),
        "rust" => signature.starts_with("pub ") || signature.starts_with("pub("),
        "java" => (top_level || has("static")) && !has("private"),
        "csharp" | "kotlin" | "swift" => top_level && !has("private") && !has("fileprivate"),
        "cpp" => top_level && !has("static"),
        _ => false,
    }
}

pub(super) fn kind(
    language: &str,
    node: Node<'_>,
    name: &str,
    container: Option<&str>,
    original: u64,
) -> u64 {
    let field_kind = |field: &str| node.child_by_field_name(field).map(|n| n.kind());
    match (language, node.kind()) {
        ("go", "type_spec") => match field_kind("type") {
            Some("struct_type") => 23,
            Some("interface_type") => 11,
            _ => original,
        },
        ("swift", "class_declaration") => match field_kind("declaration_kind") {
            Some("struct") => 23,
            Some("enum") => 10,
            _ => original,
        },
        (
            "typescript" | "typescriptreact" | "javascript" | "javascriptreact",
            "variable_declarator",
        ) if matches!(
            field_kind("value"),
            Some("arrow_function" | "function_expression")
        ) =>
        {
            12
        }
        ("cpp", "function_definition" | "declaration" | "field_declaration")
            if node.kind() == "function_definition"
                || field_kind("declarator") == Some("function_declarator") =>
        {
            if container == Some(name) {
                9
            } else if container.is_some() {
                6
            } else {
                12
            }
        }
        ("python", "function_definition")
            if node
                .parent()
                .and_then(|n| n.parent())
                .is_some_and(|parent| parent.kind() == "class_definition") =>
        {
            6
        }
        ("rust", "function_item")
            if container.is_some()
                && node
                    .parent()
                    .is_some_and(|parent| parent.kind() == "declaration_list") =>
        {
            6
        }
        ("swift" | "kotlin", "function_declaration") if container.is_some() => 6,
        _ => original,
    }
}
