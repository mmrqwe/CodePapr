//! Project configuration must save the version the user actually approved.
use super::*;
use std::fs;

const WRITE: &str = "fs/writeTextFile";

#[tokio::test]
async fn a_byte_only_change_during_staging_cancels_publication() {
    let ws = TestWorkspace::new("file-bytes");
    let file = ws.file_path("AGENTS.md");
    fs::write(&file, b"base").unwrap();
    fs::create_dir(ws.file_path(".CodePapr")).unwrap();
    let lock = fs::File::create_new(ws.file_path(".CodePapr/file-write.lock")).unwrap();
    lock.lock().unwrap();
    let (mut process, rpc) = stdio_server();
    let args = json!({"workspacePath":ws.workspace_arg(),"relativePath":"AGENTS.md","content":"draft","expectedOriginal":{"content":"base"}});
    {
        let writing = rpc.call(WRITE, &args);
        tokio::pin!(writing);
        let staged = || {
            fs::read_dir(&ws.path)
                .unwrap()
                .flatten()
                .any(|e| e.file_name().to_string_lossy().starts_with(".cp-"))
        };
        let until_staged = async {
            while !staged() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::select! {
            result = &mut writing => panic!("did not serialize final check: {result:?}"),
            result = timeout(Duration::from_secs(4), until_staged) => result.expect("did not stage"),
        }
        // The decoded text is still identical. The newly added BOM must survive.
        fs::write(&file, b"\xef\xbb\xbfbase").unwrap();
        drop(lock);
        let error = writing.await.unwrap_err();
        assert!(error.to_string().contains("FILE_WRITE_CONFLICT"), "{error}");
        assert!(!staged());
    }
    assert_eq!(fs::read(&file).unwrap(), b"\xef\xbb\xbfbase");
    drop(rpc);
    expect_exit(&mut process).await;
}

#[tokio::test]
async fn conditional_delete_requires_the_exact_existing_text() {
    let ws = TestWorkspace::new("conditional-delete");
    let path = ws.file_path("cmd.md");
    fs::write(&path, b"\xef\xbb\xbfC\r\n").unwrap();
    let (mut process, rpc) = stdio_server();
    let request = |expected: Value| json!({"workspacePath":ws.workspace_arg(),"relativePath":"cmd.md","expectedOriginal":expected});
    let method = "fs/deleteFile";
    for invalid in [json!({}), json!({"content":null}), json!({"content":true})] {
        assert!(rpc.call(method, &request(invalid)).await.is_err());
    }
    let stale = rpc
        .call(method, &request(json!({"content":"B\r\n"})))
        .await
        .unwrap_err();
    assert!(stale.to_string().contains("FILE_WRITE_CONFLICT"), "{stale}");
    assert_eq!(fs::read(&path).unwrap(), b"\xef\xbb\xbfC\r\n");
    let correct = request(json!({"content":"C\r\n"}));
    assert_eq!(rpc.call(method, &correct).await.unwrap(), true);
    assert!(!path.exists());
    assert!(rpc.call(method, &correct).await.is_err());
    assert_eq!(
        rpc.call(method, &request(Value::Null)).await.unwrap(),
        false
    );
    fs::write(&path, "").unwrap();
    assert_eq!(
        rpc.call(method, &request(json!({"content":""})))
            .await
            .unwrap(),
        true
    );
    drop(rpc);
    expect_exit(&mut process).await;
}

#[tokio::test]
async fn conditional_file_save_rechecks_the_confirmed_text_and_preserves_encoding() {
    let ws = TestWorkspace::new("conditional-file");
    let file = ws.file_path("AGENTS.md");
    let (mut process, rpc) = stdio_server();
    timeout(Duration::from_secs(12), async {
        let request = |expected: Value| {
            json!({
                "workspacePath":ws.workspace_arg(),"relativePath":"AGENTS.md",
                "content":"approved\r\n","expectedOriginal":expected,
            })
        };
        fs::write(&file, b"\xef\xbb\xbfC\r\n").unwrap();
        for previous in [Value::Null, json!(""), json!("B\r\n"), json!("C\n")] {
            let error = rpc
                .call(WRITE, &request(json!({"content":previous})))
                .await
                .unwrap_err();
            assert!(error.to_string().contains("FILE_WRITE_CONFLICT"), "{error}");
        }
        for invalid in [json!({}), json!(false), json!({"content":42})] {
            let error = rpc.call(WRITE, &request(invalid)).await.unwrap_err();
            assert!(error.to_string().contains("expectedOriginal"), "{error}");
        }
        let mut valid = request(json!({"content":"C\r\n"}));
        valid["expectedMemory"] = json!({"content":"C\r\n"});
        let mixed = rpc.call(WRITE, &valid).await.unwrap_err();
        assert!(mixed.to_string().contains("expectedOriginal"), "{mixed}");
        assert_eq!(fs::read(&file).unwrap(), b"\xef\xbb\xbfC\r\n");
        valid["expectedMemory"] = Value::Null;
        rpc.call(WRITE, &valid).await.unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"\xef\xbb\xbfapproved\r\n");

        fs::remove_file(&file).unwrap();
        let empty = request(json!({"content":""}));
        let create = request(json!({"content":null}));
        assert!(rpc.call(WRITE, &empty).await.is_err());
        assert!(!file.exists());
        rpc.call(WRITE, &create).await.unwrap();
        fs::write(&file, b"").unwrap();
        assert!(rpc.call(WRITE, &create).await.is_err());
        rpc.call(WRITE, &empty).await.unwrap();
        let mut unconditional = request(Value::Null);
        unconditional["content"] = json!("");
        rpc.call(WRITE, &unconditional).await.unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"");
    })
    .await
    .expect("conditional file write stalled");
    drop(rpc);
    expect_exit(&mut process).await;
}

#[tokio::test]
async fn two_hosts_cannot_both_replace_the_same_original() {
    let ws = TestWorkspace::new("conditional-concurrent");
    let (mut first, a) = stdio_server();
    let (mut second, b) = stdio_server();
    timeout(Duration::from_secs(15), async {
        for index in 0..8 {
            let path = format!("test-{index}.md");
            let file = ws.file_path(&path);
            let expected = if index % 2 == 0 {
                fs::write(&file, "base").unwrap();
                json!("base")
            } else {
                Value::Null
            };
            let request = |text: &str| {
                json!({
                    "workspacePath":ws.workspace_arg(),"relativePath":path,
                    "content":text,"expectedOriginal":{"content":expected},
                })
            };
            let left = request("left");
            let right = request("right");
            let (x, y) = tokio::join!(a.call(WRITE, &left), b.call(WRITE, &right));
            let (winner, error) = match (x, y) {
                (Ok(_), Err(e)) => ("left", e),
                (Err(e), Ok(_)) => ("right", e),
                result => panic!("expected exactly one publication, got {result:?}"),
            };
            assert!(error.to_string().contains("FILE_WRITE_CONFLICT"), "{error}");
            assert_eq!(fs::read_to_string(&file).unwrap(), winner);
            let mut update = request("updated");
            update["expectedOriginal"] = json!({"content":winner});
            let (save, delete) =
                tokio::join!(a.call(WRITE, &update), b.call("fs/deleteFile", &update));
            assert_ne!(save.is_ok(), delete.is_ok(), "{save:?} {delete:?}");
            if save.is_ok() {
                assert_eq!(fs::read_to_string(file).unwrap(), "updated");
            } else {
                assert!(!file.exists());
            }
        }
    })
    .await
    .expect("concurrent file writes stalled");
    drop(a);
    drop(b);
    expect_exit(&mut first).await;
    expect_exit(&mut second).await;
}
