use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, TransactionBehavior};
use serde::Deserialize;

/// A complete native roster, with case-independent storage identifiers.
pub struct CharacterVoiceRoster {
    pub revision: i64,
    pub active_ids: HashSet<String>,
    pub retired_at: HashMap<String, i64>,
    pub reference_paths: Vec<String>,
}

#[derive(Deserialize)]
struct Characters {
    characters: Vec<Character>,
}

#[derive(Deserialize)]
struct Character {
    id: String,
    voice: Option<Voice>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Voice {
    reference_sample_path: Option<String>,
    fine_tuned_model_path: Option<String>,
    model_name: Option<String>,
}

fn parse_roster(json: &str) -> Result<(HashSet<String>, Vec<String>), String> {
    let library: Characters = serde_json::from_str(json)
        .map_err(|_| "Could not verify the persisted character roster")?;
    let mut ids = HashSet::new();
    let mut paths = Vec::new();
    for character in library.characters {
        let id = character.id.trim();
        if id.is_empty()
            || id.len() > 64
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
            || !ids.insert(id.to_ascii_lowercase())
        {
            return Err("Could not verify unique character storage identifiers".into());
        }
        if let Some(voice) = character.voice {
            paths.extend(
                [
                    voice.reference_sample_path,
                    voice.fine_tuned_model_path,
                    voice.model_name,
                ]
                .into_iter()
                .flatten(),
            );
        }
    }
    Ok((ids, paths))
}

pub(super) fn record_removed_characters(
    conn: &Connection,
    previous_json: Option<&str>,
    next_json: &str,
    retired_at: i64,
) -> Result<(), String> {
    // An incomplete transition proves nothing about which IDs were removed.
    let Ok((next, _)) = parse_roster(next_json) else {
        return Ok(());
    };
    for live in &next {
        conn.execute(
            "DELETE FROM character_voice_tombstones WHERE character_id = ?1",
            [live],
        )
        .map_err(|err| format!("Could not restore the character voice ownership: {err}"))?;
    }
    if let Some(Ok((previous, _))) = previous_json.map(parse_roster) {
        for removed in previous.difference(&next) {
            conn.execute(
                "INSERT OR IGNORE INTO character_voice_tombstones (character_id, retired_at) VALUES (?1, ?2)",
                rusqlite::params![removed, retired_at],
            )
                .map_err(|err| format!("Could not record a retired character voice: {err}"))?;
        }
    }
    Ok(())
}

/// Hold the same profile writer lock as character saves until the native action returns.
pub fn with_character_voice_roster<T>(
    expected_revision: Option<i64>,
    action: impl FnOnce(&CharacterVoiceRoster) -> Result<T, String>,
) -> Result<T, String> {
    let (mut conn, _) = super::open_app_db()?;
    with_roster(&mut conn, expected_revision, action)
}

/// Read one consistent roster and release the database before scanning voice files.
pub fn load_character_voice_roster() -> Result<CharacterVoiceRoster, String> {
    let (mut conn, _) = super::open_app_db()?;
    let tx = conn
        .transaction()
        .map_err(|err| format!("Could not read the character library: {err}"))?;
    read_roster(&tx, None)
}

fn with_roster<T>(
    conn: &mut Connection,
    expected_revision: Option<i64>,
    action: impl FnOnce(&CharacterVoiceRoster) -> Result<T, String>,
) -> Result<T, String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| format!("Could not lock the character library for voice cleanup: {err}"))?;
    let roster = read_roster(&tx, expected_revision)?;
    action(&roster)
}

fn read_roster(
    conn: &Connection,
    expected_revision: Option<i64>,
) -> Result<CharacterVoiceRoster, String> {
    let (json, revision) = super::read_app_characters(conn)?;
    if expected_revision.is_some_and(|expected| expected != revision) {
        return Err("character-library-conflict".into());
    }
    let mut roster = CharacterVoiceRoster {
        revision,
        active_ids: HashSet::new(),
        retired_at: HashMap::new(),
        reference_paths: Vec::new(),
    };
    if let Some(json) = json {
        (roster.active_ids, roster.reference_paths) = parse_roster(&json)?;
        let mut stmt = conn
            .prepare("SELECT character_id, retired_at FROM character_voice_tombstones")
            .map_err(|err| format!("Could not read retired character voices: {err}"))?;
        roster.retired_at = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(|err| format!("Could not read retired character voices: {err}"))?
            .collect::<Result<_, _>>()
            .map_err(|err| format!("Could not read retired character voices: {err}"))?;
        roster
            .retired_at
            .retain(|id, _| !roster.active_ids.contains(id));
    }
    Ok(roster)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use crate::test_helpers::TestWorkspace;

    use super::super::{open_app_db_at, write_app_characters};
    use super::*;

    #[test]
    fn character_voice_roster_requires_proven_retirement_and_serializes_with_saves() {
        let temp = TestWorkspace::new("character-voice-retirement");
        let db = temp.file_path("voices.sqlite");
        let mut first = open_app_db_at(&db).unwrap();
        let mut second = open_app_db_at(&db).unwrap();
        second.busy_timeout(Duration::ZERO).unwrap();
        let initial = r#"{"characters":[{"id":"retired"},{"id":"active"}]}"#;
        let revision = write_app_characters(&mut first, initial, 0).unwrap();
        let remaining =
            r#"{"characters":[{"id":"active","voice":{"referenceSamplePath":"retired_ref.wav"}}]}"#;
        let next = write_app_characters(&mut second, remaining, revision).unwrap();
        let stale = with_roster(&mut first, Some(revision), |_| panic!("stale cleanup ran"));
        assert_eq!(stale, Err::<(), _>("character-library-conflict".into()));
        with_roster(&mut first, Some(next), |roster| {
            assert_eq!(roster.retired_at.len(), 1);
            assert!(roster.retired_at["retired"] > 0);
            assert_eq!(roster.active_ids, HashSet::from(["active".into()]));
            assert_eq!(roster.reference_paths, ["retired_ref.wav"]);
            assert!(write_app_characters(&mut second, initial, next).is_err());
            Ok(())
        })
        .unwrap();

        let revived = r#"{"characters":[{"id":"Retired"},{"id":"active"}]}"#;
        let latest = write_app_characters(&mut second, revived, next).unwrap();
        drop(first);
        drop(second);
        let mut reopened = open_app_db_at(&db).unwrap();
        with_roster(&mut reopened, Some(latest), |roster| {
            assert!(roster.retired_at.is_empty());
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn character_voice_roster_fails_closed_on_corrupt_or_incomplete_inventory() {
        for json in [
            r#"{}"#,
            r#"{"characters":[{"id":"A"},{"id":"a"}]}"#,
            r#"{"characters":[{"id":"good","voice":{"referenceSamplePath":false}}]}"#,
        ] {
            let temp = TestWorkspace::new("character-voice-invalid-roster");
            let mut conn = open_app_db_at(&temp.file_path("voices.sqlite")).unwrap();
            let revision = write_app_characters(&mut conn, json, 0).unwrap();
            let result: Result<(), _> = with_roster(&mut conn, Some(revision), |_| {
                panic!("unverified cleanup ran")
            });
            assert!(result.is_err());
        }
    }
}
