//! Resolve the same executable for availability checks and process launch.
use crate::shared::paths::is_executable_file;
use std::{
    env,
    path::{Path, PathBuf},
};

fn command_names(command: &str, extensions: Option<&str>) -> Vec<String> {
    let Some(extensions) = extensions else {
        return vec![command.to_owned()];
    };
    let suffixes = extensions
        .split(';')
        .map(str::trim)
        .filter(|ext| !ext.is_empty());
    // npm.cmd and dotnet.exe already include their executable suffix.
    if Path::new(command).extension().is_some() {
        return vec![command.to_owned()];
    }
    suffixes.map(|ext| format!("{command}{ext}")).collect()
}

fn find_command(command: &str, dotnet_tools: bool) -> Option<PathBuf> {
    let path = Path::new(command);
    if path.components().count() > 1 {
        return is_executable_file(path).then(|| path.to_path_buf());
    }
    let extensions = cfg!(windows).then(|| {
        env::var("PATHEXT")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_string())
    });
    let names = command_names(command, extensions.as_deref());
    let mut dirs: Vec<_> = env::var_os("PATH")
        .map(|paths| env::split_paths(&paths).collect())
        .unwrap_or_default();
    if dotnet_tools {
        for key in ["HOME", "USERPROFILE"] {
            if let Some(home) = env::var_os(key).filter(|value| !value.is_empty()) {
                let dir = PathBuf::from(home).join(".dotnet").join("tools");
                if !dirs.contains(&dir) {
                    dirs.push(dir);
                }
            }
        }
    }
    first_command(&dirs, &names)
}

fn first_command(dirs: &[PathBuf], names: &[String]) -> Option<PathBuf> {
    for dir in dirs {
        for name in names {
            let candidate = dir.join(name);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

pub(super) fn resolve_command_path(command: &str) -> Option<PathBuf> {
    find_command(command, false)
}

pub(super) fn find_in_path_or_dotnet_tools(command: &str) -> Option<String> {
    find_command(command, true).map(|path| path.to_string_lossy().into_owned())
}

pub(super) fn command_exists(command: &str) -> bool {
    find_command(command, true).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn honors_path_extension_order_without_doubling_explicit_suffixes() {
        let extensions = Some(".EXE; .BAT;;.CMD");
        assert_eq!(
            command_names("npm", extensions),
            ["npm.EXE", "npm.BAT", "npm.CMD"]
        );
        assert_eq!(command_names("npm.cmd", extensions), ["npm.cmd"]);
        assert_eq!(command_names("dotnet.exe", extensions), ["dotnet.exe"]);
        assert_eq!(command_names("npm", None), ["npm"]);
    }

    #[cfg(unix)]
    #[test]
    fn skips_non_executable_files_before_a_system_command() {
        use std::os::unix::fs::PermissionsExt;
        let ws = crate::test_helpers::TestWorkspace::new("lsp-command-path");
        let local = ws.file_path("sh");
        std::fs::write(&local, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&local, std::fs::Permissions::from_mode(0o644)).unwrap();
        let dirs = [ws.path.clone(), PathBuf::from("/bin")];
        let names = command_names("sh", None);
        assert_eq!(resolve_command_path(local.to_str().unwrap()), None);
        assert_eq!(first_command(&dirs, &names), Some(PathBuf::from("/bin/sh")));
        std::fs::set_permissions(&local, std::fs::Permissions::from_mode(0o750)).unwrap();
        assert_eq!(first_command(&dirs, &names), Some(local));
    }
}
