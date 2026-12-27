//! Most grammars expose "name". These declarations hide the identifier under
//! typed children, or use a language-specific field such as "declarator".
use super::AstLanguageConfig;
use tree_sitter::Node;

fn child<'tree>(node: Node<'tree>, kind: &str) -> Option<Node<'tree>> {
    let mut cursor = node.walk();
    let found = node.named_children(&mut cursor).find(|n| n.kind() == kind);
    found
}

fn cpp_name(mut node: Node<'_>) -> Option<Node<'_>> {
    loop {
        node = match node.kind() {
            "identifier" | "field_identifier" | "destructor_name" | "operator_name" => {
                return Some(node)
            }
            "qualified_identifier" | "template_function" => node.child_by_field_name("name")?,
            "reference_declarator" | "parenthesized_declarator" => node.named_child(0)?,
            _ => node.child_by_field_name("declarator")?,
        };
    }
}

impl AstLanguageConfig {
    pub(super) fn resolve_name_node<'tree>(&self, node: Node<'tree>) -> Option<Node<'tree>> {
        match (self.language_id, node.kind()) {
            ("cpp", "function_definition" | "declaration" | "field_declaration") => cpp_name(node),
            ("python", "assignment") => node
                .child_by_field_name("left")
                .filter(|n| n.kind() == "identifier"),
            ("rust", "let_declaration") => node
                .child_by_field_name("pattern")
                .filter(|n| n.kind() == "identifier"),
            ("java", "field_declaration") => node
                .child_by_field_name("declarator")?
                .child_by_field_name("name"),
            ("csharp", "variable_declaration") => {
                child(node, "variable_declarator")?.child_by_field_name("name")
            }
            ("go", "short_var_declaration") => {
                child(node.child_by_field_name("left")?, "identifier")
            }
            ("html", _) => {
                let tag = child(node, "start_tag").or_else(|| child(node, "self_closing_tag"))?;
                child(tag, "tag_name")
            }
            ("json", "pair") => {
                let key = node.child_by_field_name("key")?;
                // An escaped name can consist of multiple nodes. Avoid reporting a partial key.
                key.named_child(0).filter(|_| key.named_child_count() == 1)
            }
            ("kotlin", "property_declaration") => {
                child(child(node, "variable_declaration")?, "simple_identifier")
            }
            ("kotlin", "function_declaration") => child(node, "simple_identifier"),
            ("kotlin", _) => child(node, "type_identifier"),
            ("sql", _) => {
                let field = |n: Node<'tree>| {
                    n.child_by_field_name("name")
                        .or_else(|| n.child_by_field_name("column"))
                };
                field(node).or_else(|| {
                    let object =
                        child(node, "object_reference").or_else(|| child(node, "identifier"))?;
                    field(object).or(Some(object))
                })
            }
            _ => node.child_by_field_name("name"),
        }
    }
}
