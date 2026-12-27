use super::*;
use std::fs;

#[tokio::test]
async fn bounded_snapshot_and_index_previews_only_return_complete_text() {
    let ws = TestWorkspace::new("preview-limits");
    let (mut process, rpc) = stdio_server();
    timeout(Duration::from_secs(15), async {
        let args = json!({"workspacePath":ws.workspace_arg(),"label":"base","all":true});
        let ready = rpc.call("snapshot/ensure", &args).await.unwrap();
        assert_eq!(ready["ready"], true, "{ready}");
        let placeholder = "[binary file: 3 bytes, content omitted]";
        fs::write(ws.file_path("note.txt"), "文").unwrap();
        fs::write(ws.file_path("zero.txt"), "").unwrap();
        fs::write(ws.file_path("data.dat"), [1, 0, 2]).unwrap();
        fs::write(ws.file_path("literal.txt"), placeholder).unwrap();
        fs::write(ws.file_path("bad.txt"), [0xff]).unwrap();
        rpc.call("snapshot/create", &args).await.unwrap();
        fs::write(ws.file_path("note.txt"), "文!").unwrap();
        assert_eq!(rpc.call("git/stage", &args).await.unwrap()["ok"], true);
        // Neither limit may be inferred from this now-empty workspace file.
        fs::write(ws.file_path("note.txt"), "").unwrap();

        for (method, content) in [
            ("snapshot/fileContent", "文"),
            ("snapshot/indexFileContent", "文!"),
        ] {
            let mut query = json!({
                "workspacePath":ws.workspace_arg(),"sha":"HEAD","path":"note.txt",
                "maxBytes":content.len() - 1,
            });
            let error = rpc.call(method, &query).await.unwrap_err().to_string();
            assert!(error.contains("SNAPSHOT_FILE_TOO_LARGE"), "{error}");
            query["maxBytes"] = json!(content.len());
            assert_eq!(rpc.call(method, &query).await.unwrap(), content);
            query["maxBytes"] = json!(-1);
            let invalid = rpc.call(method, &query).await.unwrap_err().to_string();
            assert!(invalid.contains("maxBytes"), "{invalid}");
            query["maxBytes"] = json!(0);
            query["path"] = json!("zero.txt");
            assert_eq!(rpc.call(method, &query).await.unwrap(), "");

            query["maxBytes"] = json!(100);
            query["path"] = json!("missing.txt");
            assert!(rpc.call(method, &query).await.is_err());
            query["path"] = json!("bad.txt");
            let invalid = rpc.call(method, &query).await.unwrap_err().to_string();
            assert!(invalid.contains("utf8"), "{invalid}");
            query["path"] = json!("literal.txt");
            assert_eq!(rpc.call(method, &query).await.unwrap(), placeholder);
            query["path"] = json!("data.dat");
            let error = rpc.call(method, &query).await.unwrap_err().to_string();
            assert!(error.contains("SNAPSHOT_BINARY_FILE"), "{error}");
            query.as_object_mut().unwrap().remove("maxBytes");
            assert_eq!(rpc.call(method, &query).await.unwrap(), placeholder);
        }
    })
    .await
    .expect("snapshot preview host stalled");
    drop(rpc);
    expect_exit(&mut process).await;
}

#[tokio::test]
async fn single_file_diff_keeps_wildcards_literal_without_changing_agent_globs() {
    let ws = TestWorkspace::new("rpc-literal-diff");
    let (mut process, rpc) = stdio_server();
    timeout(Duration::from_secs(15), async {
        let args = json!({"workspacePath":ws.workspace_arg(),"label":"base"});
        let ready = rpc.call("snapshot/ensure", &args).await.unwrap();
        assert_eq!(ready["ready"], true, "{ready}");
        for path in ["[a].txt", "a.txt"] {
            fs::write(ws.file_path(path), format!("base {path}\n")).unwrap();
        }
        rpc.call("snapshot/create", &args).await.unwrap();
        fs::write(ws.file_path("[a].txt"), "selected\n").unwrap();
        fs::write(ws.file_path("a.txt"), "sibling\n").unwrap();
        let mut query = json!({
            "workspacePath": ws.workspace_arg(), "pathspecs":["[a].txt"], "literalPaths": true,
        });
        let check_selected = |diff: &Value| {
            assert_eq!(diff["files"].as_array().unwrap().len(), 1, "{diff}");
            assert_eq!(diff["files"][0]["path"], "[a].txt");
            assert!(diff["diff"].as_str().unwrap().contains("+selected"));
            assert!(!diff["diff"].as_str().unwrap().contains("sibling"));
            assert!(!diff["stat"].as_str().unwrap().contains(" a.txt "));
        };
        check_selected(&rpc.call("git/diff", &query).await.unwrap());
        let mut glob = json!({"workspacePath":ws.workspace_arg(),"pathspecs":["*.txt"]});
        let all = rpc.call("git/diff", &glob).await.unwrap();
        assert_eq!(all["files"].as_array().unwrap().len(), 2);
        glob["literalPaths"] = json!(true);
        let absent = rpc.call("git/diff", &glob).await.unwrap();
        assert_eq!(absent["files"], json!([]));
        assert_eq!(absent["diff"], "");
        let stage = json!({"workspacePath":ws.workspace_arg(),"all":true});
        assert_eq!(rpc.call("git/stage", &stage).await.unwrap()["ok"], true);
        query["staged"] = json!(true);
        check_selected(&rpc.call("git/diff", &query).await.unwrap());
        query["literalPaths"] = json!("true");
        assert!(rpc.call("git/diff", &query).await.is_err());
    })
    .await
    .expect("file diff host stalled");
    drop(rpc);
    expect_exit(&mut process).await;
}

#[tokio::test]
async fn file_restore_is_literal_and_rejects_edits_made_after_preview() {
    let ws = TestWorkspace::new("rpc-git-restore");
    let path = ws.file_path("[a].txt");
    let (mut process, rpc) = stdio_server();
    timeout(Duration::from_secs(15), async {
        let mut params = json!({
            "workspacePath": ws.workspace_arg(), "label": "first",
            "pathspecs": ["[a].txt"], "includeUntracked": true
        });
        let ready = rpc.call("snapshot/ensure", &params).await.unwrap();
        assert_eq!(ready["ready"], true, "{ready}");
        fs::write(&path, "base").unwrap();
        rpc.call("snapshot/create", &params).await.unwrap();
        fs::write(&path, "changed").unwrap();
        fs::write(ws.file_path("a.txt"), "keep").unwrap();
        let plan = rpc.call("git/restoreFilesPlan", &params).await.unwrap();
        assert_eq!(plan["filesToRestore"], json!(["[a].txt"]));
        assert_eq!(plan["filesToDelete"], json!([]));
        assert!(plan["workspaceState"].is_string());
        params["expectedWorkspaceState"] = json!(true);
        assert!(rpc.call("git/restoreFiles", &params).await.is_err());
        params["expectedWorkspaceState"] = plan["workspaceState"].clone();
        fs::write(&path, "new edit").unwrap();
        let stale = rpc.call("git/restoreFiles", &params).await.unwrap();
        assert_eq!(stale["ok"], false);
        assert!(stale["message"]
            .as_str()
            .unwrap()
            .starts_with("SNAPSHOT_WORKSPACE_CHANGED:"));
        assert!(stale["backupRef"].is_null());
        assert_eq!(fs::read(&path).unwrap(), b"new edit");
        let fresh = rpc.call("git/restoreFilesPlan", &params).await.unwrap();
        params["expectedWorkspaceState"] = fresh["workspaceState"].clone();
        let done = rpc.call("git/restoreFiles", &params).await.unwrap();
        assert_eq!(done["ok"], true);
        assert!(done["backupRef"].is_string());
        assert_eq!(fs::read(&path).unwrap(), b"base");
        assert_eq!(fs::read(ws.file_path("a.txt")).unwrap(), b"keep");
        // Legacy RPC callers may omit the preview token.
        params
            .as_object_mut()
            .unwrap()
            .remove("expectedWorkspaceState");
        fs::write(&path, "legacy edit").unwrap();
        let legacy = rpc.call("git/restoreFiles", &params).await.unwrap();
        assert_eq!(legacy["ok"], true);
        assert_eq!(fs::read(&path).unwrap(), b"base");
    })
    .await
    .expect("file restore host stalled");
    drop(rpc);
    expect_exit(&mut process).await;
}

#[tokio::test]
async fn confirmation_cannot_overwrite_changes_made_after_preview() {
    let ws = TestWorkspace::new("snapshot-rpc");
    let file = ws.file_path("notes");
    let (mut process, rpc) = stdio_server();
    let mut args = json!({ "workspacePath": ws.workspace_arg(), "label": "base" });
    timeout(Duration::from_secs(15), async {
        let ready = rpc.call("snapshot/ensure", &args).await.unwrap();
        assert_eq!(ready["ready"], true, "{ready}");
        fs::write(&file, "base").unwrap();
        let snapshot = rpc.call("snapshot/create", &args).await.unwrap();
        args["targetSha"] = snapshot["sha"].clone();
        fs::write(&file, "first edit").unwrap();
        let plan = rpc.call("snapshot/restorePlan", &args).await.unwrap();
        assert_eq!(plan["filesToRestore"][0]["path"], "notes");
        assert!(plan["workspaceState"].is_string());

        args["expectedWorkspaceState"] = json!(false);
        assert!(rpc.call("snapshot/restoreExecute", &args).await.is_err());
        args["expectedWorkspaceState"] = plan["workspaceState"].clone();
        fs::write(&file, "changed while confirming").unwrap();
        let err = rpc
            .call("snapshot/restoreExecute", &args)
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("SNAPSHOT_WORKSPACE_CHANGED"),
            "{err}"
        );
        assert_eq!(fs::read(&file).unwrap(), b"changed while confirming");

        let plan = rpc.call("snapshot/restorePlan", &args).await.unwrap();
        args["expectedWorkspaceState"] = plan["workspaceState"].clone();
        let restored = rpc.call("snapshot/restoreExecute", &args).await.unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"base");
        assert!(restored.get("noChanges").is_none());
        let clean = rpc.call("snapshot/restorePlan", &args).await.unwrap();
        assert_eq!(clean["noChanges"], true);
        let mut repeat = args.clone();
        repeat["expectedWorkspaceState"] = clean["workspaceState"].clone();
        let repeated = rpc.call("snapshot/restoreExecute", &repeat).await.unwrap();
        assert_eq!(repeated["noChanges"], true);
        assert!(repeated["backupRef"].is_null() && repeated["backupSha"].is_null());
        args["expectedBackupSha"] = json!(1);
        assert!(rpc.call("snapshot/restoreUndo", &args).await.is_err());
        args["expectedBackupSha"] = snapshot["sha"].clone();
        let err = rpc.call("snapshot/restoreUndo", &args).await.unwrap_err();
        assert!(err.to_string().contains("SNAPSHOT_BACKUP_CHANGED"), "{err}");
        assert_eq!(fs::read(&file).unwrap(), b"base");
        args["expectedBackupSha"] = restored["backupSha"].clone();
        let err = rpc.call("snapshot/restoreUndo", &args).await.unwrap_err();
        assert!(
            err.to_string().contains("SNAPSHOT_WORKSPACE_CHANGED"),
            "{err}"
        );
        args["targetSha"] = restored["backupSha"].clone();
        let undo = rpc.call("snapshot/restorePlan", &args).await.unwrap();
        args["expectedWorkspaceState"] = undo["workspaceState"].clone();
        rpc.call("snapshot/restoreUndo", &args).await.unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"changed while confirming");

        // Older clients do not send a preview token.
        args.as_object_mut()
            .unwrap()
            .remove("expectedWorkspaceState");
        args["targetSha"] = snapshot["sha"].clone();
        rpc.call("snapshot/restoreExecute", &args).await.unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"base");
    })
    .await
    .expect("snapshot host stalled");
    drop(rpc);
    expect_exit(&mut process).await;
}
