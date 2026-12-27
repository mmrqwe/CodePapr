use super::*;

#[test]
fn app_character_library_rejects_stale_revisions_after_reopening() {
    let workspace = TestWorkspace::new("character-library-cas");
    let path = workspace.file_path("characters.sqlite");
    let mut first = open_app_db_at(&path).unwrap();
    let mut second = open_app_db_at(&path).unwrap();
    assert_eq!(read_app_characters(&first).unwrap(), (None, 0));

    let original = r#"{"characters":[{"id":"role-a"}]}"#;
    let initial_revision = write_app_characters(&mut first, original, 0).unwrap();
    assert!(initial_revision > 0);
    assert_eq!(
        write_app_characters(&mut second, "{}", 0).unwrap_err(),
        "character-library-conflict"
    );

    // A legacy row's existing timestamp is its initial revision, even if the clock goes back.
    let legacy_revision = unix_millis().unwrap() + 60_000;
    first
        .execute(
            "UPDATE settings SET updated_at = ?1 WHERE key = ?2",
            params![legacy_revision, APP_CHARACTERS_KEY],
        )
        .unwrap();
    assert_eq!(
        read_app_characters(&second).unwrap(),
        (Some(original.into()), legacy_revision)
    );

    let winner = r#"{"characters":[{"id":"role-survivor"}]}"#;
    let next_revision = write_app_characters(&mut first, winner, legacy_revision).unwrap();
    assert_eq!(next_revision, legacy_revision + 1);
    drop(first);
    drop(second);

    let mut reopened = open_app_db_at(&path).unwrap();
    assert_eq!(
        write_app_characters(&mut reopened, "{}", legacy_revision).unwrap_err(),
        "character-library-conflict"
    );
    assert_eq!(
        read_app_characters(&reopened).unwrap(),
        (Some(winner.into()), next_revision)
    );
}

#[test]
fn character_activity_claim_is_revision_checked_and_survives_reopen() {
    let workspace = TestWorkspace::new("character-activity-cas");
    let path = workspace.file_path("activity.sqlite");
    let mut first = open_app_db_at(&path).unwrap();
    let mut second = open_app_db_at(&path).unwrap();
    let empty = read_character_activity(&first).unwrap();
    assert!(empty.activity_json.is_none());
    assert_eq!(empty.revision, 0);

    let original = r#"{"version":1,"roles":{}}"#;
    let revision = write_character_activity(&mut first, original, 0).unwrap();
    assert!(revision > 0);
    assert_eq!(
        write_character_activity(&mut second, "{}", 0).unwrap_err(),
        "character-activity-conflict"
    );

    let running = r#"{"version":1,"roles":{"role-a":{"status":"running"}}}"#;
    let next_revision = write_character_activity(&mut second, running, revision).unwrap();
    assert!(next_revision > revision);
    assert!(write_character_activity(&mut first, "[]", next_revision).is_err());
    drop(first);
    drop(second);

    let reopened = open_app_db_at(&path).unwrap();
    let persisted = read_character_activity(&reopened).unwrap();
    assert_eq!(persisted.activity_json.as_deref(), Some(running));
    assert_eq!(persisted.revision, next_revision);
}
