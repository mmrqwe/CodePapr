use super::{executable_name, node, Discovery};
use crate::test_helpers::TestWorkspace;
use std::fs;

#[test]
fn probes_bin_and_flat_layouts_in_the_same_order_as_launch() {
    let ws = TestWorkspace::new("managed-binary");
    let first = ws.file_path("bundled");
    let next = ws.file_path("cached");
    let tools = Discovery {
        roots: vec![first.clone(), next.clone()],
    };
    let exe = executable_name("tool");
    let binary = first.join("pack/bin").join(&exe);
    let backup = next.join("pack").join(&exe);
    fs::create_dir_all(binary.parent().unwrap()).unwrap();
    fs::create_dir_all(backup.parent().unwrap()).unwrap();
    assert!(tools.tool(&["pack", &exe]).is_none());
    assert!(tools.binary_folder("pack", "tool").is_none());
    fs::write(&binary, b"one").unwrap();
    fs::write(&backup, b"two").unwrap();
    assert_eq!(tools.tool(&["pack", &exe]).unwrap().0, binary);
    assert_eq!(
        tools.binary_folder("pack", "tool").unwrap().0,
        first.join("pack")
    );
    fs::remove_file(binary).unwrap();
    assert_eq!(tools.tool(&["pack", &exe]).unwrap().0, backup);
}

#[test]
fn reports_only_the_usable_languages_of_a_partial_web_package() {
    let ws = TestWorkspace::new("managed-web");
    let root = ws.file_path("node-packages/node_modules/vscode-langservers-extracted");
    fs::create_dir_all(root.join("bin")).unwrap();
    fs::write(root.join("package.json"), "{}").unwrap();
    let css = node::server("scss").unwrap();
    let html = node::server("html").unwrap();
    let json = node::server("jsonc").unwrap();
    fs::write(root.join("bin").join(css.command), "css").unwrap();
    assert_eq!(css.package_path(&ws.path, false), Some(root.clone()));
    assert_eq!(html.package_path(&ws.path, false), None);
    assert_eq!(json.package_path(&ws.path, false), None);
    assert!(!node::bundled_node_package_installed(&ws.path, css.package));
    for spec in [html, json] {
        fs::write(root.join("bin").join(spec.command), "ok").unwrap();
    }
    assert!(node::bundled_node_package_installed(&ws.path, css.package));
}

#[test]
fn managed_typescript_requires_the_runtime_declarations() {
    let ws = TestWorkspace::new("typescript-library");
    let packages = ws.path.join("node-packages/node_modules");
    let server = node::server("typescript").unwrap();
    let compiler = packages.join("typescript");
    let package = packages.join(server.package);
    for dir in [&package, &compiler] {
        fs::create_dir_all(dir.join("lib")).unwrap();
        fs::write(dir.join("package.json"), "{}").unwrap();
    }
    fs::write(package.join("lib/cli.mjs"), "server").unwrap();
    fs::write(compiler.join("lib/tsserver.js"), "compiler").unwrap();
    assert!(server.package_path(&ws.path, false).is_none());
    assert!(!node::bundled_node_package_installed(
        &ws.path,
        "typescript"
    ));

    for file in ["lib.d.ts", "lib.es5.d.ts", "lib.dom.d.ts"] {
        fs::write(compiler.join("lib").join(file), "declarations").unwrap();
    }
    assert!(node::bundled_node_package_installed(&ws.path, "typescript"));
    assert_eq!(server.package_path(&ws.path, false), Some(package));
}

#[test]
fn does_not_advertise_empty_runtime_directories() {
    let ws = TestWorkspace::new("managed-runtime");
    let tools = Discovery {
        roots: vec![ws.path.clone()],
    };
    for dir in ["node-runtime", "node-packages", "dotnet-sdk"] {
        fs::create_dir_all(ws.file_path(dir)).unwrap();
        assert_eq!(tools.runtime_dir(dir, &[dir]), None);
    }
    let node = ws.file_path("node-runtime").join(executable_name("node"));
    fs::write(node, b"node fixture").unwrap();
    let runtime = tools.runtime("node-runtime", "Node", &["html"], &["node-runtime"]);
    assert!(runtime.available);
    assert_eq!(runtime.size_bytes, 12);
}
