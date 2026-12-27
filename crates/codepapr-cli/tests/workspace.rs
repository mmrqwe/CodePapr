//! A TCP host can run in a different directory. A failed local lookup must
//! never send a relative path for the host to resolve against its own cwd.
use codepapr_core::host_auth;
use serde_json::{json, Value};
use std::{fs, path::Path, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    process::Command,
    time::timeout,
};

#[test]
fn doctor_reports_future_schema_offline_without_modifying_project_files() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("project #1");
    fs::create_dir(&workspace).unwrap();
    let doctor = |json: bool| {
        let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_codepapr-cli"));
        command
            .current_dir(&workspace)
            .env("CODEPAPR_AGENT_NODE", temp.path().join("absent-node"))
            .env_remove("CODEPAPR_AUTH_TOKEN")
            .args(["--server", "127.0.0.1:0", "doctor"]);
        if json {
            command.arg("--json");
        }
        let output = command.output().unwrap();
        assert!(output.status.success());
        String::from_utf8(output.stdout).unwrap()
    };
    let report = || serde_json::from_str::<Value>(&doctor(true)).unwrap();
    let dir = workspace.join(".CodePapr");
    assert!(report()["workspace"]["databaseVersion"].is_null());
    assert!(!dir.exists());
    codepapr_core::db::load_project_state(workspace.to_str().unwrap().into()).unwrap();
    let version = report()["workspace"]["databaseVersion"].as_i64().unwrap();
    let db = dir.join("project.sqlite");
    let mut newer = fs::read(&db).unwrap();
    // user_version is the big-endian 32-bit field at offset 60 in a closed
    // SQLite database. This fixture needs no sqlite3 command-line utility.
    newer[60..64].copy_from_slice(&999_i32.to_be_bytes());
    fs::write(&db, &newer).unwrap();
    let report = report();
    let error = report["workspace"]["databaseError"].as_str().unwrap();
    assert!(error.starts_with("project-schema-too-new:"), "{error}");
    assert!(error.contains("999") && error.contains(&version.to_string()));
    assert!(doctor(false).contains(error));
    assert_eq!(fs::read(&db).unwrap(), newer);
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
}

#[tokio::test]
async fn relative_workspace_is_resolved_by_the_cli_before_contacting_the_host() {
    let temp = tempfile::tempdir().unwrap();
    let client = temp.path().join("client");
    let host = temp.path().join("host");
    fs::create_dir_all(client.join("valid")).unwrap();
    fs::write(client.join("ordinary-file"), "not a directory").unwrap();
    for name in ["missing", "ordinary-file", "valid"] {
        fs::create_dir_all(host.join(name)).unwrap();
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    let token = host_auth::random_token();
    let server_token = token.clone();
    let request = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let (reader, mut writer) = socket.into_split();
        let mut lines = BufReader::new(reader).lines();
        let nonce = host_auth::new_nonce();
        writer
            .write_all(host_auth::challenge_line(&nonce).as_bytes())
            .await
            .unwrap();
        let auth = lines.next_line().await.unwrap().unwrap();
        let (id, proof) = host_auth::accept_client_auth(&server_token, &nonce, &auth).unwrap();
        let ok = json!({"jsonrpc":"2.0","id":id,"result":{"serverProof":proof}});
        writer
            .write_all(format!("{ok}\n").as_bytes())
            .await
            .unwrap();
        let line = lines.next_line().await.unwrap().unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        let reply = json!({"jsonrpc":"2.0","id":request["id"],"result":{"ok":true}});
        writer
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .unwrap();
        request
    });

    for (path, command, success) in [
        ("missing", &["--help"][..], true),
        ("missing", &["--version"][..], true),
        (
            "missing",
            &["fs", "write", "fixture.txt", "test"][..],
            false,
        ),
        (
            "ordinary-file",
            &["fs", "write", "fixture.txt", "test"][..],
            false,
        ),
        ("valid", &["fs", "write", "fixture.txt", "test"][..], true),
    ] {
        let mut cli = Command::new(env!("CARGO_BIN_EXE_codepapr-cli"));
        cli.current_dir(&client)
            .kill_on_drop(true)
            .env("CODEPAPR_AUTH_TOKEN", &token)
            .args(["--server", &addr, "-C", path])
            .args(command);
        let output = timeout(Duration::from_secs(10), cli.output())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            output.status.success(),
            success,
            "{path} {command:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let request = timeout(Duration::from_secs(2), request)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(request["method"], "fs/writeTextFile");
    let workspace = Path::new(request["params"]["workspacePath"].as_str().unwrap());
    assert!(workspace.is_absolute());
    assert_eq!(
        host.join(workspace).canonicalize().unwrap(),
        client.join("valid").canonicalize().unwrap()
    );
}
