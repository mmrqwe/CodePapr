use super::*;

fn ast(language: &str, source: &str) -> Vec<UnifiedSymbolDefinition> {
    register_default_providers();
    let provider = language_providers(language)
        .unwrap()
        .into_iter()
        .find(|provider| provider.source() == SymbolSource::Ast)
        .expect("test fixture requires a tree-sitter grammar");
    provider.extract_symbols("relative", source).unwrap()
}

fn check(symbols: &[UnifiedSymbolDefinition], name: &str, kind: u64, container: Option<&str>) {
    assert!(
        symbols.iter().any(|symbol| {
            symbol.name == name
                && symbol.kind == kind
                && symbol.container_name.as_deref() == container
        }),
        "missing {container:?}.{name} of kind {kind} in {symbols:?}"
    );
}

#[test]
fn typed_receivers_and_impl_blocks_keep_their_owner() {
    let symbols = ast(
        "rust",
        "pub struct Reader<'a>(&'a str);\nimpl<'a> Reader<'a> {\n  pub fn run(&self) {}\n}\nfn outside() {}",
    );
    check(&symbols, "Reader", 23, None);
    check(&symbols, "run", 6, Some("Reader"));
    check(&symbols, "outside", 12, None);
    assert_eq!(symbols.iter().filter(|s| s.name == "Reader").count(), 1);
    assert!(
        symbols
            .iter()
            .find(|s| s.name == "Reader")
            .unwrap()
            .exported
    );
    let symbols = ast(
        "go",
        "package data\ntype Box[T any] struct { item T }\nfunc (b *Box[V]) Get() V { return b.item }\nfunc hidden() {}",
    );
    check(&symbols, "Box", 23, None);
    check(&symbols, "Get", 6, Some("Box"));
    assert!(symbols.iter().find(|s| s.name == "Box").unwrap().exported);
    assert!(
        !symbols
            .iter()
            .find(|s| s.name == "hidden")
            .unwrap()
            .exported
    );
}

#[test]
fn callable_and_method_kinds_match_desktop_consumers() {
    let symbols = ast(
        "cpp",
        "class App {\npublic:\n App();\n void run() {}\n};\nint main() { return 0; }",
    );
    check(&symbols, "App", 9, Some("App"));
    check(&symbols, "run", 6, Some("App"));
    check(&symbols, "main", 12, None);
    let symbols = ast("python", "class Host:\n    def run(self):\n        pass\n");
    check(&symbols, "run", 6, Some("Host"));
    let symbols = ast("swift", "protocol Task {}\nstruct List: Task {}\n");
    check(&symbols, "List", 23, None);
    check(&symbols, "Task", 11, None);
    let symbols = ast(
        "typescript",
        "export const run = () => 1;\nexport function helper() {}\nconst privateValue = 2;",
    );
    check(&symbols, "run", 12, None);
    assert!(symbols
        .iter()
        .filter(|s| s.name != "privateValue")
        .all(|s| s.exported));
    assert!(
        !symbols
            .iter()
            .find(|s| s.name == "privateValue")
            .unwrap()
            .exported
    );
}

#[test]
fn a_java_static_import_can_resolve_its_public_member() {
    let symbols = ast(
        "java",
        "public class Util {\n public static void run() {}\n private static void hidden() {}\n}",
    );
    for name in ["Util", "run"] {
        assert!(symbols.iter().find(|s| s.name == name).unwrap().exported);
    }
    assert!(
        !symbols
            .iter()
            .find(|s| s.name == "hidden")
            .unwrap()
            .exported
    );
}

#[test]
fn successful_empty_parses_do_not_fall_back_to_commented_declarations() {
    register_default_providers();
    for (language, declaration) in [
        ("java", "public class Example {}"),
        ("cpp", "class Fake {};"),
        ("typescript", "export function example() {}"),
        ("csharp", "class Hidden {}"),
    ] {
        let content = format!("/*\n{declaration}\n*/\n");
        let resolved = resolve_symbols(language.into(), "relative".into(), content).unwrap();
        assert!(resolved.is_empty(), "{language}: {resolved:?}");
    }
}
