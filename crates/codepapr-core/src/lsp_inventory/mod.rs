#[cfg(windows)]
use super::offline_packs;
use super::{
    executable_name, find_jdtls_launcher, jdtls_configuration_dir, managed_java_executable,
    managed_node_runtime_in_root, node, repo_root,
};
use super::{find_in_path_or_dotnet_tools, managed_root_source, managed_tool_roots};
use serde::Serialize;
use std::path::{Path, PathBuf};

mod catalog;
mod size;
#[cfg(test)]
mod tests;
pub use catalog::collect_lsp_inventory;
use size::directory_size;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspRuntimeInfo {
    pub id: String,
    pub label: String,
    pub used_by: Vec<String>,
    pub origin: String,
    pub path: Option<String>,
    pub size_bytes: u64,
    pub available: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspFamilyInfo {
    pub family_id: String,
    pub label: String,
    pub language_ids: Vec<String>,
    pub available: bool,
    pub origin: String,
    pub tool_label: String,
    pub path: Option<String>,
    pub size_bytes: u64,
    pub uses_runtime: Option<String>,
    pub running: bool,
    pub enabled: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspInventory {
    pub families: Vec<LspFamilyInfo>,
    pub runtimes: Vec<LspRuntimeInfo>,
}

struct Discovery {
    roots: Vec<PathBuf>,
}

struct Family<'a> {
    id: &'a str,
    label: &'a str,
    languages: &'a [&'a str],
    path: &'a [&'a str],
    commands: &'a [&'a str],
    tool_label: &'a str,
    runtime: Option<&'a str>,
    include_size: bool,
}

struct Located {
    path: PathBuf,
    origin: &'static str,
    bytes: u64,
}

impl Located {
    fn packed(path: &[&str], include_size: bool) -> Option<Self> {
        #[cfg(windows)]
        if let Some((archive, size)) = offline_packs::packed_tool(path.first()?) {
            return Some(Self {
                path: archive,
                origin: "bundled",
                bytes: if include_size { size } else { 0 },
            });
        }
        #[cfg(not(windows))]
        let _ = (path, include_size);
        None
    }

    fn managed((path, source): (PathBuf, &'static str), include_size: bool) -> Self {
        Self {
            origin: match source {
                "managed-cache" => "cache",
                "system" => "system",
                _ => "bundled",
            },
            bytes: if include_size {
                directory_size(&path)
            } else {
                0
            },
            path,
        }
    }
}

// Snapshot search roots once per request, without caching component state or sizes.
impl Discovery {
    fn new() -> Self {
        Self {
            roots: managed_tool_roots(),
        }
    }

    fn lookup(&self, find: impl Fn(&Path) -> Option<PathBuf>) -> Option<(PathBuf, &'static str)> {
        self.roots
            .iter()
            .find_map(|root| find(root).map(|path| (path, managed_root_source(root))))
    }

    fn binary_folder(&self, folder: &str, binary: &str) -> Option<(PathBuf, &'static str)> {
        let exe = executable_name(binary);
        self.lookup(|root| {
            let path = root.join(folder);
            (path.join(&exe).is_file() || path.join("bin").join(&exe).is_file()).then_some(path)
        })
    }

    fn tool(&self, relative: &[&str]) -> Option<(PathBuf, &'static str)> {
        let (name, parent) = relative.split_last()?;
        self.lookup(|root| {
            let folder: PathBuf = root.join(parent.iter().collect::<PathBuf>());
            let direct = folder.join(name);
            if direct.is_file() {
                return Some(direct);
            }
            let packed = folder.join("bin").join(name);
            (parent.last() != Some(&"bin") && packed.is_file()).then_some(packed)
        })
    }

    fn component(&self, spec: &Family<'_>) -> Option<(PathBuf, &'static str)> {
        if let Some(server) = node::server(spec.id) {
            return self
                .lookup(|root| server.package_path(root, false))
                .or_else(|| {
                    server
                        .package_path(&repo_root()?, true)
                        .map(|path| (path, "system"))
                });
        }
        match spec.id {
            "csharp" => self.binary_folder("csharp-ls", "csharp-ls"),
            "java" => self.lookup(|root| {
                let path = root.join("java").join("jdtls");
                find_jdtls_launcher(&path)?;
                jdtls_configuration_dir(&path)?;
                Some(path)
            }),
            _ => self.tool(spec.path),
        }
    }

    fn runtime_dir(&self, id: &str, relative: &[&str]) -> Option<(PathBuf, &'static str)> {
        self.lookup(|root| {
            let path = root.join(relative.iter().collect::<PathBuf>());
            let valid = match id {
                "node-runtime" => managed_node_runtime_in_root(root).is_some(),
                "node-packages" => node::SERVERS
                    .iter()
                    .any(|server| server.package_path(root, false).is_some()),
                "dotnet-sdk" => path.join(executable_name("dotnet")).is_file(),
                "java-jre" => {
                    path.is_dir() && managed_java_executable(&root.join("java")).is_some()
                }
                _ => path.is_dir(),
            };
            valid.then_some(path)
        })
    }

    fn family(&self, spec: Family<'_>) -> LspFamilyInfo {
        let tool = self
            .component(&spec)
            .map(|item| Located::managed(item, spec.include_size))
            .or_else(|| {
                let command = spec
                    .commands
                    .iter()
                    .find_map(|cmd| find_in_path_or_dotnet_tools(cmd))?;
                Some(Located {
                    path: command.into(),
                    origin: "system",
                    bytes: 0,
                })
            })
            .or_else(|| Located::packed(spec.path, spec.include_size));
        LspFamilyInfo {
            family_id: spec.id.to_owned(),
            label: spec.label.to_owned(),
            language_ids: spec.languages.iter().map(|id| id.to_string()).collect(),
            available: tool.is_some(),
            origin: tool
                .as_ref()
                .map_or("missing", |item| item.origin)
                .to_owned(),
            tool_label: spec.tool_label.to_owned(),
            size_bytes: tool.as_ref().map_or(0, |item| item.bytes),
            path: tool.map(|item| item.path.to_string_lossy().into_owned()),
            uses_runtime: spec.runtime.map(str::to_string),
            running: false,
            enabled: true,
        }
    }

    fn runtime(
        &self,
        id: &str,
        label: &str,
        used_by: &[&str],
        relative: &[&str],
    ) -> LspRuntimeInfo {
        let tool = self
            .runtime_dir(id, relative)
            .map(|item| Located::managed(item, true))
            .or_else(|| Located::packed(relative, true));
        LspRuntimeInfo {
            id: id.to_owned(),
            label: label.to_owned(),
            used_by: used_by.iter().map(|item| item.to_string()).collect(),
            origin: tool
                .as_ref()
                .map_or("missing", |item| item.origin)
                .to_owned(),
            size_bytes: tool.as_ref().map_or(0, |item| item.bytes),
            available: tool.is_some(),
            path: tool.map(|item| item.path.to_string_lossy().into_owned()),
        }
    }
}

pub(super) fn find_managed_tool(relative: &[&str]) -> Option<(PathBuf, &'static str)> {
    Discovery::new().tool(relative)
}
