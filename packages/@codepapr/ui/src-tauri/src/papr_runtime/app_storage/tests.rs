use super::*;
use crate::app_runtime::{register_app_workspace, unregister_app_workspace};

const MANIFEST: &str = r#"{"spec":"papr/0.1","name":"Storage fixture"}"#;

fn mount(id: &str, root: &tempfile::TempDir) {
    let dir = root.path().join(".CodePapr/apps").join(id);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("manifest.json"), MANIFEST).unwrap();
    register_app_workspace(
        id.into(),
        root.path().display().to_string(),
        Some(MANIFEST.into()),
    )
    .unwrap();
}

#[tokio::test]
async fn sqlite_work_runs_off_the_invoking_thread() {
    let root = tempfile::tempdir().unwrap();
    let id = "storage-worker";
    mount(id, &root);
    let worker = with_storage(id.into(), "storage:read", |_, _| {
        Ok(std::thread::current().id())
    })
    .await
    .unwrap();
    unregister_app_workspace(id.into());
    assert_ne!(worker, std::thread::current().id());
}

// Poll once so the request has captured its mount and joined the FIFO.
async fn queued<F: std::future::Future + Unpin>(future: &mut F) {
    tokio::select! {
        biased;
        _ = future => panic!("request bypassed the active operation"),
        _ = std::future::ready(()) => {}
    }
}

#[tokio::test]
async fn a_cancelled_caller_keeps_its_turn_until_sqlite_returns_only_for_its_mount() {
    use std::time::Duration;
    let root = tempfile::tempdir().unwrap();
    let first = "storage-ordered";
    let other = "storage-independent";
    mount(first, &root);
    mount(other, &root);
    let (entered, wait) = tokio::sync::oneshot::channel();
    let (release, held) = std::sync::mpsc::channel();
    let caller = tokio::spawn(with_storage(first.into(), "storage:write", move |_, _| {
        entered.send(()).unwrap();
        held.recv_timeout(Duration::from_secs(8))
            .map_err(|err| err.to_string())
    }));
    wait.await.unwrap();
    caller.abort();
    assert!(caller.await.unwrap_err().is_cancelled());
    let mut write = Box::pin(papr_storage_set(first.into(), "one".into(), "value".into()));
    let mut read = Box::pin(papr_storage_get(first.into(), "one".into()));
    queued(&mut write).await;
    queued(&mut read).await;
    tokio::time::timeout(
        Duration::from_secs(3),
        papr_storage_set(other.into(), "one".into(), "independent".into()),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(app_context::get(first).unwrap().storage.try_lock().is_err());
    release.send(()).unwrap();
    let (read, write) = tokio::join!(read, write);
    write.unwrap();
    assert_eq!(read.unwrap().as_deref(), Some("value"));
    assert_eq!(
        papr_storage_get(other.into(), "one".into())
            .await
            .unwrap()
            .as_deref(),
        Some("independent")
    );
    assert_eq!(papr_storage_keys(first.into()).await.unwrap(), ["one"]);
    papr_storage_delete(first.into(), "one".into())
        .await
        .unwrap();
    assert!(papr_storage_keys(first.into()).await.unwrap().is_empty());
    unregister_app_workspace(first.into());
    unregister_app_workspace(other.into());
}

#[tokio::test]
async fn queued_writes_do_not_follow_an_id_across_workspace_changes_or_remounts() {
    let workspace = tempfile::tempdir().unwrap();
    let another = tempfile::tempdir().unwrap();
    let id = "storage-remount";
    for mode in ["switch", "reopen", "replace"] {
        mount(id, &workspace);
        let held = app_context::get(id).unwrap().storage.lock_owned().await;
        let mut old = Box::pin(papr_storage_set(id.into(), "late".into(), mode.into()));
        queued(&mut old).await;
        match mode {
            "switch" => mount(id, &another),
            "reopen" => {
                unregister_app_workspace(id.into());
                mount(id, &workspace);
            }
            _ => {
                use crate::app_market_install::{papr_install_app_files, AppInstallFileItem};
                let files = [("manifest.json", MANIFEST), ("index.html", "updated")]
                    .map(|(path, content)| AppInstallFileItem {
                        relative_path: path.into(),
                        content: content.into(),
                    });
                papr_install_app_files(
                    Some(workspace.path().display().to_string()),
                    "workspace".into(),
                    id.into(),
                    files.into(),
                )
                .await
                .unwrap();
            }
        }
        drop(held);
        assert!(old.await.unwrap_err().contains("重新挂载"), "{mode}");
        assert!(papr_storage_keys(id.into()).await.unwrap().is_empty());
        assert!(
            db::papr_storage_keys(workspace.path().to_str().unwrap(), id)
                .unwrap()
                .is_empty()
        );
        unregister_app_workspace(id.into());
    }
}
