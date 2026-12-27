use std::collections::HashSet;
use std::fs::{self, Metadata};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use codepapr_core::db::CharacterVoiceRoster;
use serde_json::{json, Value};

use super::sanitize_character_id;

mod cleanup;
pub(super) use cleanup::{prune, Cleanup};

struct VoiceStorageEntry {
    path: PathBuf,
    size: u64,
    newest: Option<SystemTime>,
    directory: bool,
    retired_at: Option<i64>,
}

pub(super) fn summary(
    directory: &Path,
    roster: &CharacterVoiceRoster,
    protected_ids: &[String],
) -> Result<Value, String> {
    let entries = scan(directory, roster, protected_ids, None, true)?;
    let total = entries
        .iter()
        .fold(0_u64, |sum, entry| sum.saturating_add(entry.size));
    let orphan = entries
        .iter()
        .filter(|entry| entry.retired_at.is_some())
        .fold(0_u64, |sum, entry| sum.saturating_add(entry.size));
    Ok(json!({
        "totalBytes": total, "orphanBytes": orphan, "revision": roster.revision,
        "storageState": cleanup::storage_state(&entries),
    }))
}

fn scan(
    directory: &Path,
    roster: &CharacterVoiceRoster,
    protected_ids: &[String],
    only_id: Option<&str>,
    include_protected_entries: bool,
) -> Result<Vec<VoiceStorageEntry>, String> {
    let protected_ids: HashSet<_> = protected_ids
        .iter()
        .map(|id| sanitize_character_id(id).map(str::to_ascii_lowercase))
        .collect::<Result<_, _>>()?;
    let Some(root) = voice_root(directory)? else {
        return Ok(Vec::new());
    };
    let reference_names = referenced_entries(&roster.reference_paths);
    let mut entries = Vec::new();
    for entry in read_directory(&root)? {
        let entry = entry.map_err(|err| format!("Cannot inspect voices directory: {err}"))?;
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)
            .map_err(|err| format!("Cannot inspect voice entry: {err}"))?;
        let directory = metadata.is_dir();
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        let owner = storage_owner(&name, directory).filter(|owner| {
            !roster.active_ids.contains(*owner)
                && !protected_ids.contains(*owner)
                && only_id.is_none_or(|target| target == *owner)
        });
        let retired_at = owner
            .and_then(|id| roster.retired_at.get(id).copied())
            .filter(|_| !reference_names.contains(&name));
        if !include_protected_entries && retired_at.is_none() {
            continue;
        }
        let Some(tree) = checked_tree(&path, &metadata)? else {
            continue;
        };
        let retired_at = retired_at.filter(|retired| predates_retirement(tree.newest, *retired));
        entries.push(VoiceStorageEntry {
            path,
            size: tree.bytes,
            newest: tree.newest,
            directory,
            retired_at,
        });
    }
    Ok(entries)
}

pub(super) fn voice_root(path: &Path) -> Result<Option<PathBuf>, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("Cannot inspect voices directory: {err}")),
    };
    if is_link(&metadata) || !metadata.is_dir() {
        return Err("Voice storage is not an ordinary profile directory".into());
    }
    if let Some(parent) = path.parent() {
        let metadata = fs::symlink_metadata(parent)
            .map_err(|err| format!("Cannot inspect voice profile: {err}"))?;
        if is_link(&metadata) {
            return Err("Voice profile is a linked directory".into());
        }
    }
    path.canonicalize()
        .map(Some)
        .map_err(|err| format!("Cannot resolve voices directory: {err}"))
}

fn read_directory(path: &Path) -> Result<fs::ReadDir, String> {
    fs::read_dir(path).map_err(|err| format!("Cannot read voice storage: {err}"))
}

pub(super) fn is_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    metadata.file_type().is_symlink()
}

struct VoiceTree {
    bytes: u64,
    newest: Option<SystemTime>,
}

fn checked_tree(path: &Path, metadata: &Metadata) -> Result<Option<VoiceTree>, String> {
    if is_link(metadata) {
        return Ok(None);
    }
    let mut newest = entry_timestamp(metadata);
    if metadata.is_file() {
        return Ok(Some(VoiceTree {
            bytes: metadata.len(),
            newest,
        }));
    }
    if !metadata.is_dir() {
        return Ok(None);
    }
    let mut directories = vec![path.to_path_buf()];
    let mut size = 0_u64;
    while let Some(directory) = directories.pop() {
        for entry in read_directory(&directory)? {
            let entry = entry.map_err(|err| format!("Cannot inspect voice files: {err}"))?;
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path)
                .map_err(|err| format!("Cannot inspect voice files: {err}"))?;
            if is_link(&metadata) {
                return Ok(None);
            }
            newest = newest
                .zip(entry_timestamp(&metadata))
                .map(|(first, second)| first.max(second));
            if metadata.is_dir() {
                directories.push(path);
            } else if metadata.is_file() {
                size = size.saturating_add(metadata.len());
            } else {
                return Ok(None);
            }
        }
    }
    Ok(Some(VoiceTree {
        bytes: size,
        newest,
    }))
}

fn entry_timestamp(metadata: &Metadata) -> Option<SystemTime> {
    let modified = metadata.modified().ok()?;
    Some(
        metadata
            .created()
            .ok()
            .map_or(modified, |created| created.max(modified)),
    )
}

fn predates_retirement(newest: Option<SystemTime>, retired_at: i64) -> bool {
    let Some(age) = newest.and_then(|time| time.duration_since(UNIX_EPOCH).ok()) else {
        return false;
    };
    u128::try_from(retired_at).is_ok_and(|retirement| age.as_millis() < retirement)
}

fn storage_owner(name: &str, directory: bool) -> Option<&str> {
    if directory {
        return sanitize_character_id(name).ok();
    }
    let (id, suffix) = name.split_once("_ref.")?;
    let valid_extension = !suffix.is_empty()
        && suffix.len() <= 16
        && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric());
    let content_addressed_wav = suffix.strip_suffix(".wav").is_some_and(|digest| {
        digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
    });
    if valid_extension || content_addressed_wav {
        sanitize_character_id(id).ok()
    } else {
        None
    }
}

fn referenced_entries(paths: &[String]) -> HashSet<String> {
    let mut names = HashSet::new();
    for path in paths {
        add_path_names(&mut names, path);
        // A persisted reference may point through a former alias or link.
        if let Ok(path) = Path::new(path).canonicalize() {
            add_path_names(&mut names, &path.to_string_lossy());
        }
    }
    names
}

fn add_path_names(names: &mut HashSet<String>, path: &str) {
    names.extend(
        path.split(['/', '\\'])
            .filter(|part| !part.is_empty())
            .map(str::to_ascii_lowercase),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roster(retired_ids: &[&str]) -> CharacterVoiceRoster {
        CharacterVoiceRoster {
            revision: 8,
            active_ids: HashSet::from(["live".into()]),
            retired_at: retired_ids
                .iter()
                .map(|id| ((*id).to_owned(), i64::MAX))
                .collect(),
            reference_paths: Vec::new(),
        }
    }

    #[test]
    fn prune_only_removes_confirmed_retired_storage_and_protects_drafts_and_cross_references() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let immutable = format!("gone_ref_ref.{}.wav", "a".repeat(64));
        for name in [
            "gone_ref_ref.wav",
            &immutable,
            "gone_ref.wav",
            "live_ref.wav",
            "draft_ref.wav",
            "shared_ref.wav",
            "README",
            "protected_ref.wav",
        ] {
            fs::write(root.join(name), b"a").unwrap();
        }
        fs::create_dir_all(root.join("gone_ref/train")).unwrap();
        fs::write(root.join("gone_ref/train/metadata.list"), b"m").unwrap();
        let mut roster = roster(&["gone_ref", "shared", "protected"]);
        roster
            .reference_paths
            .push(root.join("shared_ref.wav").to_string_lossy().into_owned());
        let info = summary(root, &roster, &["protected".into()]).unwrap();
        assert_eq!(info["orphanBytes"], 3);
        assert_eq!(info["revision"], 8);
        let deleted = prune(
            root,
            &roster,
            &["protected".into()],
            Cleanup::Orphans {
                expected_state: info["storageState"].as_str().unwrap(),
            },
        )
        .unwrap();
        assert_eq!(deleted["deletedFiles"], 3);
        for name in [
            "gone_ref.wav",
            "live_ref.wav",
            "draft_ref.wav",
            "shared_ref.wav",
            "README",
            "protected_ref.wav",
        ] {
            assert!(root.join(name).exists(), "missing protected {name}");
        }
        assert!(!root.join(&immutable).exists());
        assert!(!root.join("gone_ref").exists());
    }

    #[test]
    fn manual_cleanup_rejects_a_changed_set_before_removing_anything() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let roster = roster(&["left", "right", "new"]);
        fs::write(root.join("left_ref.wav"), b"left").unwrap();
        fs::write(root.join("right_ref.wav"), b"right").unwrap();
        let state = summary(root, &roster, &[]).unwrap();
        fs::rename(root.join("right_ref.wav"), root.join("new_ref.wav")).unwrap();
        let changed = summary(root, &roster, &[]).unwrap();
        assert_eq!(state["orphanBytes"], changed["orphanBytes"]);
        assert_ne!(state["storageState"], changed["storageState"]);
        let stale = Cleanup::Orphans {
            expected_state: state["storageState"].as_str().unwrap(),
        };
        assert_eq!(
            prune(root, &roster, &[], stale).unwrap_err(),
            "voice-storage-changed"
        );
        assert!(root.join("left_ref.wav").exists());
        assert!(root.join("new_ref.wav").exists());
        fs::write(root.join("live_ref.wav"), b"protected").unwrap();
        let current = Cleanup::Orphans {
            expected_state: changed["storageState"].as_str().unwrap(),
        };
        let result = prune(root, &roster, &[], current).unwrap();
        assert_eq!(result["deletedFiles"], 2);
        assert_eq!(result["failedEntries"], 0);
        assert!(root.join("live_ref.wav").exists());
    }

    #[cfg(windows)]
    #[test]
    fn manual_cleanup_reports_locked_files_and_allows_a_fresh_retry() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let roster = roster(&["one", "two"]);
        let file = root.join("one_ref.wav");
        fs::write(&file, b"locked").unwrap();
        fs::write(root.join("two_ref.wav"), b"other").unwrap();
        let lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(3)
            .open(&file)
            .unwrap();
        let clean = || {
            let info = summary(root, &roster, &[]).unwrap();
            prune(
                root,
                &roster,
                &[],
                Cleanup::Orphans {
                    expected_state: info["storageState"].as_str().unwrap(),
                },
            )
            .unwrap()
        };
        let first = clean();
        assert_eq!(first["failedEntries"], 1);
        assert_eq!(first["deletedFiles"], 1);
        assert_eq!(first["freedBytes"], 5);
        assert!(file.exists());
        drop(lock);
        assert_eq!(clean()["freedBytes"], 6);
        assert!(!file.exists());
    }

    #[test]
    fn targeted_cleanup_rejects_revived_and_unknown_ids() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("LIVE_ref.wav");
        fs::write(&file, b"a").unwrap();
        for id in ["LIVE", "unknown"] {
            assert_eq!(
                prune(
                    directory.path(),
                    &roster(&["live"]),
                    &[],
                    Cleanup::DeletedCharacter(id)
                )
                .unwrap_err(),
                "character-library-conflict"
            );
        }
        assert!(file.exists());
    }

    #[test]
    fn prune_preserves_files_written_after_retirement() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("gone_ref.wav");
        fs::write(&file, b"new draft").unwrap();
        let mut roster = roster(&["gone"]);
        roster.retired_at.insert("gone".into(), 1);
        assert_eq!(
            prune(
                directory.path(),
                &roster,
                &[],
                Cleanup::DeletedCharacter("gone")
            )
            .unwrap()["deletedFiles"],
            0
        );
        assert!(file.is_file());
    }
}
