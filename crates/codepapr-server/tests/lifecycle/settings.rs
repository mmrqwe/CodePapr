use super::*;

fn settings_host(home: &TestWorkspace) -> (Child, host_rpc::HostRpc) {
    let mut child = server()
        .arg("--stdio")
        .env("HOME", &home.path)
        .env("USERPROFILE", &home.path)
        .env("CODEPAPR_TEST_HOME", &home.path)
        .env("CODEPAPR_SETTINGS_VAULT_DIR", home.file_path("vault"))
        .spawn()
        .unwrap();
    let rpc = host_rpc::HostRpc::new(
        child.stdout.take().unwrap(),
        child.stdin.take().unwrap(),
        |_| {},
    );
    (child, rpc)
}

fn settings(response: &Value) -> Value {
    serde_json::from_str(response["settingsJson"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn settings_versions_and_recent_edits_survive_independent_windows() {
    let home = TestWorkspace::new("settings-windows");
    let (mut child, first) = settings_host(&home);
    let (mut other, second) = settings_host(&home);
    let initial = first.call("db/loadSettings", &json!({})).await.unwrap();
    assert_eq!(initial["revision"], "0");
    let original = json!({"lang":"en","modelProfiles":[{"id":"one"}],"recentWorkspaces":[]});
    let save = |doc: &Value, revision: &Value| json!({"settingsJson":doc.to_string(),"expectedRevision":revision});
    first
        .call("db/saveSettings", &save(&original, &initial["revision"]))
        .await
        .unwrap();
    let stale = second.call("db/loadSettings", &json!({})).await.unwrap();
    let updated = json!({"lang":"en","modelProfiles":[{"id":"one"},{"id":"two"}]});
    let saved = first
        .call("db/saveSettings", &save(&updated, &stale["revision"]))
        .await
        .unwrap();
    for revision in [&stale["revision"], &json!(123), &json!("")] {
        assert!(second
            .call("db/saveSettings", &save(&original, revision))
            .await
            .is_err());
    }
    let note = |path| json!({"path":path});
    second
        .call("db/noteRecentWorkspace", &note("path-a"))
        .await
        .unwrap();
    first
        .call("db/noteRecentWorkspace", &note("path-b"))
        .await
        .unwrap();
    let change = |action: Value| json!({"workspacesJson":"[]","change":action});
    let pinned = second
        .call(
            "db/setRecentWorkspaces",
            &change(json!({"kind":"pin","path":"path-a","pinned":true})),
        )
        .await
        .unwrap();
    assert_eq!(settings(&pinned)["recentWorkspaces"][1]["pinned"], true);
    let mut edited = updated.clone();
    edited["lang"] = json!("zh-CN");
    edited["recentWorkspaces"] = json!([]);
    let latest = first
        .call("db/saveSettings", &save(&edited, &saved["revision"]))
        .await
        .unwrap();
    assert_eq!(
        settings(&latest)["recentWorkspaces"],
        settings(&pinned)["recentWorkspaces"]
    );
    let bad = change(json!({"kind":"remove","path":false}));
    assert!(second.call("db/setRecentWorkspaces", &bad).await.is_err());
    second
        .call(
            "db/setRecentWorkspaces",
            &change(json!({"kind":"remove","path":"path-a"})),
        )
        .await
        .unwrap();
    let current = first.call("db/loadSettings", &json!({})).await.unwrap();
    let value = settings(&current);
    assert_eq!(current["revision"], latest["revision"]);
    assert_eq!(value["lang"], "zh-CN");
    assert_eq!(value["modelProfiles"].as_array().unwrap().len(), 2);
    assert_eq!(value["modelProfiles"][1]["id"], "two");
    assert_eq!(value["modelProfiles"][1]["apiKey"], "");
    assert_eq!(value["recentWorkspaces"].as_array().unwrap().len(), 1);
    assert_eq!(value["recentWorkspaces"][0]["path"], "path-b");
    // An older client may still explicitly import a complete document.
    first
        .call(
            "db/saveSettings",
            &json!({"settingsJson": original.to_string()}),
        )
        .await
        .unwrap();
    let imported = second.call("db/loadSettings", &json!({})).await.unwrap();
    assert_eq!(settings(&imported)["recentWorkspaces"], json!([]));
    assert_ne!(imported["revision"], current["revision"]);
    drop(first);
    drop(second);
    expect_exit(&mut child).await;
    expect_exit(&mut other).await;
}

#[tokio::test]
async fn credential_edits_invalidate_other_windows_without_losing_unrelated_keys() {
    let home = TestWorkspace::new("vault-windows");
    let (mut child, first) = settings_host(&home);
    let (mut other, second) = settings_host(&home);
    let empty = json!({});
    let save = |key: &str, revision: &Value| {
        json!({
            "settingsJson": json!({
                "apiKey":"primary-fixture",
                "modelProfiles":[{"id":"main","apiKey":key}]
            }).to_string(),
            "expectedRevision":revision
        })
    };
    let saved = first
        .call("db/saveSettings", &save("fixture-one", &json!("0")))
        .await
        .unwrap();
    assert!(!saved["settingsJson"].as_str().unwrap().contains("fixture"));
    let old = second.call("db/loadSettings", &empty).await.unwrap();
    assert_eq!(settings(&old)["modelProfiles"][0]["apiKey"], "fixture-one");
    let rev = &old["revision"];
    // Both processes have read views. Only one simultaneous change may win.
    let a = save("fixture-two", rev);
    let b = save("fixture-alt", rev);
    let (left, right) = tokio::join!(
        first.call("db/saveSettings", &a),
        second.call("db/saveSettings", &b)
    );
    assert_ne!(left.is_ok(), right.is_ok());
    let expected = if left.is_ok() {
        "fixture-two"
    } else {
        "fixture-alt"
    };
    let mut current = Value::Null;
    for client in [&first, &second] {
        let response = client.call("db/loadSettings", &empty).await.unwrap();
        assert_eq!(settings(&response)["apiKey"], "primary-fixture");
        assert_eq!(settings(&response)["modelProfiles"][0]["apiKey"], expected);
        current = response["revision"].clone();
    }
    first
        .call("db/saveSettings", &save("", &current))
        .await
        .unwrap();
    let cleared = second.call("db/loadSettings", &empty).await.unwrap();
    assert_eq!(settings(&cleared)["modelProfiles"][0]["apiKey"], "");
    drop(first);
    drop(second);
    expect_exit(&mut child).await;
    expect_exit(&mut other).await;

    let (mut reopened, third) = settings_host(&home);
    let restored = third.call("db/loadSettings", &empty).await.unwrap();
    assert_eq!(settings(&restored)["apiKey"], "primary-fixture");
    assert_eq!(settings(&restored)["modelProfiles"][0]["apiKey"], "");
    drop(third);
    expect_exit(&mut reopened).await;
}
