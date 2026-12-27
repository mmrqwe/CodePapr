use super::{
    checked_tree, is_link, predates_retirement, sanitize_character_id, scan, VoiceStorageEntry,
};
use codepapr_core::db::CharacterVoiceRoster;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::Path, time::UNIX_EPOCH};

pub(in crate::tts) enum Cleanup<'a> {
    DeletedCharacter(&'a str),
    Orphans { expected_state: &'a str },
}

/// The character revision guards ownership. Separately bind a manual cleanup
/// to the paths, sizes and newest timestamps shown by the storage scan.
pub(super) fn storage_state(entries: &[VoiceStorageEntry]) -> String {
    let mut retired: Vec<_> = entries
        .iter()
        .filter(|entry| entry.retired_at.is_some())
        .collect();
    retired.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    let mut digest = Sha256::new();
    for entry in retired {
        let path = entry.path.as_os_str().as_encoded_bytes();
        digest.update((path.len() as u64).to_le_bytes());
        digest.update(path);
        digest.update([u8::from(entry.directory)]);
        digest.update(entry.size.to_le_bytes());
        let nanos = entry
            .newest
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |time| time.as_nanos());
        digest.update(nanos.to_le_bytes());
    }
    format!("{:x}", digest.finalize())
}

pub(in crate::tts) fn prune(
    directory: &Path,
    roster: &CharacterVoiceRoster,
    protected_ids: &[String],
    cleanup: Cleanup<'_>,
) -> Result<Value, String> {
    let target = match cleanup {
        Cleanup::DeletedCharacter(id) => {
            let id = sanitize_character_id(id)?.to_ascii_lowercase();
            if !roster.retired_at.contains_key(&id) || roster.active_ids.contains(&id) {
                return Err("character-library-conflict".into());
            }
            Some(id)
        }
        Cleanup::Orphans { .. } => None,
    };
    let entries = scan(directory, roster, protected_ids, target.as_deref(), false)?;
    if let Cleanup::Orphans { expected_state } = cleanup {
        if storage_state(&entries) != expected_state {
            return Err("voice-storage-changed".into());
        }
    }
    let mut removed = 0_u64;
    let mut failed = 0_u64;
    let mut freed = 0_u64;
    for entry in entries {
        let Some(retired_at) = entry.retired_at else {
            continue;
        };
        if remove_unchanged(&entry, retired_at).is_err() {
            failed += 1;
            continue;
        }
        removed += 1;
        freed = freed.saturating_add(entry.size);
    }
    if target.is_some() && failed != 0 {
        return Err("Some voice files could not be removed".into());
    }
    Ok(json!({ "deletedFiles": removed, "freedBytes": freed, "failedEntries": failed }))
}

fn remove_unchanged(entry: &VoiceStorageEntry, retired_at: i64) -> Result<(), String> {
    let metadata = fs::symlink_metadata(&entry.path).map_err(|err| err.to_string())?;
    if is_link(&metadata) || metadata.is_dir() != entry.directory {
        return Err("voice-storage-changed".into());
    }
    let tree = checked_tree(&entry.path, &metadata)?.ok_or("voice-storage-changed")?;
    if tree.bytes != entry.size
        || tree.newest != entry.newest
        || !predates_retirement(tree.newest, retired_at)
    {
        return Err("voice-storage-changed".into());
    }
    if entry.directory {
        fs::remove_dir_all(&entry.path)
    } else {
        fs::remove_file(&entry.path)
    }
    .map_err(|err| err.to_string())
}
