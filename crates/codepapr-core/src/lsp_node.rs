//! One definition per managed Node language server for discovery, launch and repair.
use super::{
    dedupe, managed_root_source, managed_tool_roots, repo_root, resolve_node_command_for_root,
    ManagedLspCommand,
};
use std::path::{Path, PathBuf};

pub(super) struct Server {
    pub languages: &'static [&'static str],
    pub label: &'static str,
    pub package: &'static str,
    pub command: &'static str,
    pub launch_label: &'static str,
    entry: &'static str,
    arg: &'static str,
}

pub(super) const SERVERS: &[Server] = &[
    Server {
        languages: &[
            "typescript",
            "javascript",
            "typescriptreact",
            "javascriptreact",
        ],
        label: "TypeScript / JavaScript",
        package: "typescript-language-server",
        command: "typescript-language-server",
        launch_label: "TypeScript language server",
        entry: "lib/cli.mjs",
        arg: "--stdio",
    },
    Server {
        languages: &["html"],
        label: "HTML",
        package: "vscode-langservers-extracted",
        command: "vscode-html-language-server",
        launch_label: "HTML language server",
        entry: "bin/vscode-html-language-server",
        arg: "--stdio",
    },
    Server {
        languages: &["css", "scss", "less"],
        label: "CSS / SCSS / Less",
        package: "vscode-langservers-extracted",
        command: "vscode-css-language-server",
        launch_label: "CSS language server",
        entry: "bin/vscode-css-language-server",
        arg: "--stdio",
    },
    Server {
        languages: &["json", "jsonc"],
        label: "JSON",
        package: "vscode-langservers-extracted",
        command: "vscode-json-language-server",
        launch_label: "JSON language server",
        entry: "bin/vscode-json-language-server",
        arg: "--stdio",
    },
    Server {
        languages: &["yaml"],
        label: "YAML",
        package: "yaml-language-server",
        command: "yaml-language-server",
        launch_label: "YAML language server",
        entry: "bin/yaml-language-server",
        arg: "--stdio",
    },
    Server {
        languages: &["python"],
        label: "Python",
        package: "pyright",
        command: "pyright-langserver",
        launch_label: "Pyright",
        entry: "langserver.index.js",
        arg: "--stdio",
    },
    Server {
        languages: &["shellscript"],
        label: "Shell",
        package: "bash-language-server",
        command: "bash-language-server",
        launch_label: "Bash language server",
        entry: "out/cli.js",
        arg: "start",
    },
];

pub(super) fn server(language: &str) -> Option<&'static Server> {
    SERVERS
        .iter()
        .find(|spec| spec.languages.contains(&language))
}

impl Server {
    pub fn package_path(&self, root: &Path, development: bool) -> Option<PathBuf> {
        let packages = if development {
            root.to_path_buf()
        } else {
            root.join("node-packages")
        };
        // Managed TypeScript servers ship with their own compiler. Without
        // its standard library even a valid hover response may be just 'any'.
        if !development && self.package == "typescript-language-server" && !has_typescript(root) {
            return None;
        }
        let path = packages.join("node_modules").join(self.package);
        (path.join("package.json").is_file() && path.join(self.entry).is_file()).then_some(path)
    }

    pub fn commands(&self) -> Vec<ManagedLspCommand> {
        let roots = managed_tool_roots();
        let mut commands = roots
            .iter()
            .filter_map(|root| self.command_for_root(root, &roots, false))
            .collect::<Vec<_>>();
        if let Some(repo) = repo_root() {
            commands.extend(self.command_for_root(&repo, &roots, true));
        }
        dedupe(commands)
    }

    pub fn command_for_root(
        &self,
        root: &Path,
        managed: &[PathBuf],
        development: bool,
    ) -> Option<ManagedLspCommand> {
        let package = self.package_path(root, development)?;
        let node = resolve_node_command_for_root(root, managed)?;
        Some(ManagedLspCommand {
            command: node,
            args: vec![
                package.join(self.entry).to_string_lossy().into_owned(),
                self.arg.to_owned(),
            ],
            tool_origin: "managed".into(),
            tool_source: if development {
                "workspace-node-package"
            } else {
                managed_root_source(root)
            }
            .into(),
            tool_label: self.launch_label.to_owned(),
            managed_cache_path: Some(package.to_string_lossy().into_owned()),
        })
    }
}

fn has_typescript(root: &Path) -> bool {
    let package = root.join("node-packages/node_modules/typescript");
    [
        "package.json",
        "lib/tsserver.js",
        "lib/lib.d.ts",
        "lib/lib.es5.d.ts",
        "lib/lib.dom.d.ts",
    ]
    .iter()
    .all(|path| package.join(path).is_file())
}

/// A package.json left by an interrupted npm install is insufficient. A web
/// server package contains three separate CLI entry points.
pub(super) fn bundled_node_package_installed(root: &Path, package: &str) -> bool {
    if package == "typescript" {
        return has_typescript(root);
    }
    let mut entries = SERVERS
        .iter()
        .filter(|spec| spec.package == package)
        .peekable();
    entries.peek().is_some() && entries.all(|spec| spec.package_path(root, false).is_some())
}
