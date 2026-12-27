//! Local and global copies must share a gate: either one can become visible
//! while a workspace copy is replaced. Keep inactive applications out of the map.
use std::collections::HashMap;
use std::sync::{
    Arc, Mutex, MutexGuard, OnceLock, RwLock, RwLockReadGuard, RwLockWriteGuard, TryLockError, Weak,
};

type Gates = Mutex<HashMap<String, Weak<AppData>>>;

fn gates() -> &'static Gates {
    static GATES: OnceLock<Gates> = OnceLock::new();
    GATES.get_or_init(Mutex::default)
}

#[derive(Default)]
pub(crate) struct AppData {
    files: RwLock<()>,
    installation: Mutex<()>,
}

impl AppData {
    pub(crate) fn for_id(id: &str) -> Arc<Self> {
        let mut gates = gates().lock().unwrap_or_else(|e| e.into_inner());
        let key = id.to_lowercase();
        if let Some(gate) = gates.get(&key).and_then(Weak::upgrade) {
            return gate;
        }
        gates.retain(|_, gate| gate.strong_count() > 0);
        let gate = Arc::new(Self::default());
        gates.insert(key, Arc::downgrade(&gate));
        gate
    }

    // Synchronous SDK commands can run on the UI thread. Never wait here
    // for publication, which runs on a blocking worker.
    pub(crate) fn access(&self) -> Result<RwLockReadGuard<'_, ()>, String> {
        self.files
            .try_read()
            .map_err(|_| "应用正在更新或卸载，请稍后重试".into())
    }

    pub(super) fn begin_change(&self) -> RwLockWriteGuard<'_, ()> {
        self.files.write().unwrap_or_else(|e| e.into_inner())
    }

    // npm may run for minutes. Never wait for it under APP_CHANGES or block SDK file access.
    pub(crate) fn try_package_operation(&self) -> Result<MutexGuard<'_, ()>, String> {
        match self.installation.try_lock() {
            Ok(job) => Ok(job),
            Err(TryLockError::Poisoned(err)) => Ok(err.into_inner()),
            Err(TryLockError::WouldBlock) => {
                Err("应用正在安装依赖、打包、更新或卸载，请稍后重试".into())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::AppData;
    use crate::papr_runtime::{app_storage, services};

    #[test]
    fn publish_waits_for_current_operations_and_rejects_new_ones_for_both_copies() {
        use tauri::async_runtime::block_on;
        let id = "app-lock-fixture";
        let reading = AppData::for_id(id);
        let operation = reading.access().unwrap();
        let publishing = AppData::for_id("App-Lock-Fixture");
        assert!(publishing.files.try_write().is_err());
        drop(operation);

        let change = publishing.begin_change();
        assert!(AppData::for_id("another-app").access().is_ok());
        let errors = [
            block_on(app_storage::papr_storage_get(id.into(), "k".into())).unwrap_err(),
            block_on(app_storage::papr_storage_set(id.into(), "k".into(), "v".into())).unwrap_err(),
            block_on(app_storage::papr_storage_delete(id.into(), "k".into())).unwrap_err(),
            block_on(app_storage::papr_storage_keys(id.into())).unwrap_err(),
            block_on(app_storage::papr_inbox_append(
                id.into(),
                "channel".into(),
                serde_json::Value::Null,
                None,
            ))
            .unwrap_err(),
            services::papr_fs_read(id.into(), "file".into(), None, None).unwrap_err(),
            services::papr_fs_write(id.into(), "file".into(), "v".into(), None).unwrap_err(),
            services::papr_fs_list(id.into(), None).err().unwrap(),
            services::papr_fs_delete(id.into(), "file".into()).unwrap_err(),
            services::papr_fs_exists(id.into(), "file".into()).unwrap_err(),
        ];
        assert!(
            errors.iter().all(|error| error.contains("更新或卸载")),
            "{errors:?}"
        );
        drop(change);
        assert!(reading.access().is_ok());
    }

    #[test]
    fn dependency_install_excludes_same_app_publish_and_removal_only() {
        use super::super::{install_app_files, remove_installation, AppInstallFileItem};
        use std::fs;

        let workspace = tempfile::tempdir().unwrap();
        let id = "busy-installation";
        let target = workspace.path().join(".CodePapr/apps").join(id);
        fs::create_dir_all(&target).unwrap();
        fs::write(
            target.join("manifest.json"),
            r#"{"spec":"papr/0.1","name":"Demo"}"#,
        )
        .unwrap();
        fs::write(target.join("index.html"), "previous").unwrap();
        let data = AppData::for_id("Busy-Installation");
        let job = data.try_package_operation().unwrap();
        assert!(AppData::for_id("another-app")
            .try_package_operation()
            .is_ok());
        assert!(AppData::for_id(id).access().is_ok());
        let item = |name: &str, content: &str| AppInstallFileItem {
            relative_path: name.into(),
            content: content.into(),
        };
        let update = install_app_files(
            Some(workspace.path().display().to_string()),
            "workspace".into(),
            id.into(),
            vec![
                item("manifest.json", r#"{"spec":"papr/0.1","name":"Demo"}"#),
                item("index.html", "next"),
            ],
        );
        let remove = remove_installation(id, &target, true);
        assert!(update.unwrap_err().contains("安装依赖"));
        assert!(remove.unwrap_err().contains("安装依赖"));
        assert_eq!(
            fs::read_to_string(target.join("index.html")).unwrap(),
            "previous"
        );
        drop(job);
        remove_installation(id, &target, true).unwrap();
        assert!(!target.exists());
    }

    #[test]
    fn inactive_gates_do_not_accumulate_across_app_launches() {
        let prefix = "job-lifetime-test-";
        for n in 0..256 {
            let app = AppData::for_id(&format!("{prefix}{n}"));
            let _job = app.try_package_operation().unwrap();
        }
        let _next = AppData::for_id("job-lifetime-cleanup");
        let gates = super::gates().lock().unwrap();
        assert!(!gates.keys().any(|id| id.starts_with(prefix)));
    }
}
