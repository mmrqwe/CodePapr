use super::*;
use crate::test_helpers::TestWorkspace;

fn idle_fixture() -> Command {
    #[cfg(windows)]
    let mut cmd = background_command("cmd");
    #[cfg(windows)]
    cmd.args(["/D", "/Q"]);
    #[cfg(not(windows))]
    let mut cmd = Command::new("sh");
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    prepare_new_process_group(&mut cmd);
    cmd
}

#[test]
fn concurrent_background_starts_share_one_registered_process() {
    let workspace = TestWorkspace::new("background-concurrent");
    let root = canonical_workspace(&workspace.workspace_arg())
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let gate = std::sync::Barrier::new(6);
    let results: Vec<_> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..6)
            .map(|_| {
                scope.spawn(|| {
                    let cmd = idle_fixture();
                    gate.wait();
                    spawn_and_register_background(
                        root.clone(),
                        None,
                        "fixture".into(),
                        vec![],
                        None,
                        cmd,
                    )
                })
            })
            .collect();
        workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect()
    });
    let stopped = stop_all_background_processes(Some(root), Some("test".into())).unwrap();
    let results: Vec<_> = results.into_iter().map(Result::unwrap).collect();
    assert_eq!(results.iter().filter(|result| result.started).count(), 1);
    assert!(results.iter().all(|result| result.pid == results[0].pid));
    assert!(results
        .iter()
        .all(|result| result.started_at == results[0].started_at));
    assert_eq!(stopped.stopped, 1);
    assert_eq!(stopped.failed, 0);
}

struct Cleanup(String);

impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = stop_all_background_processes(Some(self.0.clone()), Some("fixture".into()));
    }
}

#[test]
fn global_background_matches_explicit_scope_and_keeps_the_original_start_time() {
    let root = TestWorkspace::new("app-without-project");
    let app_dir = canonical_workspace(&root.workspace_arg()).unwrap();
    let launch = || {
        spawn_and_register_background(
            GLOBAL_APP_WORKSPACE.to_string(),
            Some(app_dir.clone()),
            "fixture".into(),
            vec![],
            None,
            idle_fixture(),
        )
        .unwrap()
    };
    let first = launch();
    let existing = launch();
    let pid = first.pid.unwrap();
    let scope = Some(GLOBAL_APP_WORKSPACE.to_string());
    let rows = list_background_processes(scope.clone()).unwrap();
    let unrelated = stop_background_process_if_matches(
        pid,
        None,
        Some(root.workspace_arg()),
        Some(first.started_at),
    );
    let stopped = stop_background_process_if_matches(pid, None, scope, Some(first.started_at));
    let _ = stop_app_background_processes(&app_dir);
    assert!(first.started && !existing.started);
    assert_eq!(first.pid, existing.pid);
    let serialized = serde_json::to_value(existing).unwrap();
    assert_eq!(serialized["startedAt"], first.started_at);
    assert!(rows
        .iter()
        .any(|row| row.pid == pid && row.started_at == first.started_at));
    assert!(rows
        .iter()
        .all(|row| row.workspace_path == GLOBAL_APP_WORKSPACE));
    assert!(unrelated.is_err());
    assert!(stopped.unwrap().stopped);
}

#[test]
fn background_stops_match_the_displayed_workspace_and_process_lifetime() {
    let workspace = TestWorkspace::new("background-targets");
    let other = TestWorkspace::new("background-targets-other");
    let root = workspace.workspace_arg();
    let _cleanup = Cleanup(root.clone());
    let start = |name: &str| {
        let key = canonical_workspace(&root).unwrap();
        spawn_and_register_background(
            key.to_string_lossy().into_owned(),
            None,
            name.into(),
            vec![],
            None,
            idle_fixture(),
        )
        .unwrap()
        .pid
        .unwrap()
    };
    let pid = start("listed");
    let first = list_background_processes(Some(root.clone()))
        .unwrap()
        .pop()
        .unwrap();
    let captured = || ProcessIdentity {
        pid,
        started_at: first.started_at,
    };
    assert_eq!(first.pid, pid);
    assert!(first.started_at > 1_000_000_000_000);
    let newer_pid = start("started-after-list");

    assert!(
        stop_background_process_if_matches(pid, None, Some(other.workspace_arg()), None).is_err()
    );
    assert!(stop_background_process_if_matches(
        pid,
        None,
        Some(root.clone()),
        Some(first.started_at - 1)
    )
    .is_err());
    let batch = |ws: &TestWorkspace, items| {
        stop_background_processes_if_listed(Some(ws.workspace_arg()), None, Some(items))
            .unwrap()
            .stopped
    };
    assert_eq!(batch(&workspace, vec![]), 0);
    assert_eq!(batch(&other, vec![captured()]), 0);
    let stale = ProcessIdentity {
        pid,
        started_at: first.started_at - 1,
    };
    assert_eq!(batch(&workspace, vec![stale]), 0);
    assert!(background_process_alive(pid));
    assert_eq!(batch(&workspace, vec![captured()]), 1);
    assert!(!background_process_alive(pid));
    assert!(background_process_alive(newer_pid));

    let row = list_background_processes(Some(root.clone()))
        .unwrap()
        .pop()
        .unwrap();
    let result =
        stop_background_process_if_matches(newer_pid, None, Some(root), Some(row.started_at))
            .unwrap();
    assert!(result.stopped);
}

#[test]
fn workspace_takeover_only_stops_its_own_global_backend() {
    let shared = TestWorkspace::new("global-app");
    let owner = canonical_workspace(&shared.workspace_arg()).unwrap();
    let first = TestWorkspace::new("global-app-first");
    let second = TestWorkspace::new("global-app-second");
    let start = |ws: &TestWorkspace, app_dir: Option<PathBuf>| {
        let key = canonical_workspace(&ws.workspace_arg()).unwrap();
        spawn_and_register_background(
            key.to_string_lossy().into_owned(),
            app_dir,
            "fixture".into(),
            vec![],
            None,
            idle_fixture(),
        )
        .unwrap()
        .pid
        .unwrap()
    };
    let _a = Cleanup(first.workspace_arg());
    let _b = Cleanup(second.workspace_arg());
    let a = start(&first, Some(owner.clone()));
    let b = start(&second, Some(owner.clone()));
    let ordinary = start(&first, None);
    assert!(stop_workspace_app_background_processes(&owner, "").is_err());
    assert_eq!(
        stop_workspace_app_background_processes(&owner, &first.workspace_arg()).unwrap(),
        1
    );
    assert!(!background_process_alive(a));
    assert!(background_process_alive(b));
    assert!(background_process_alive(ordinary));
    assert_eq!(stop_app_background_processes(&owner).unwrap(), 1);
}

#[test]
fn app_stop_distinguishes_identical_commands_and_ports_by_installation() {
    let workspace = TestWorkspace::new("app-process-owner");
    let root = workspace.workspace_arg();
    let _cleanup = Cleanup(root.clone());
    let install = |id: &str| {
        let dir = workspace.file_path(&format!(".CodePapr/apps/{id}"));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("manifest.json"), "{}").unwrap();
        dir
    };
    let first_dir = install("first");
    let other_dir = install("other");
    #[cfg(windows)]
    let (program, args) = (
        "ping",
        vec!["-n".to_string(), "30".into(), "127.0.0.1".into()],
    );
    #[cfg(not(windows))]
    let (program, args) = ("sleep", vec!["30".to_string()]);
    let url = Some("http://localhost:9999".to_owned());
    let start = |id: &str| {
        start_app_background_command(
            root.clone(),
            id.to_string(),
            program.into(),
            Some(args.clone()),
            url.clone(),
            None,
            None,
        )
        .unwrap()
    };

    let first = start("first");
    let other = start("other");
    let ordinary = start_workspace_background_command(
        root.clone(),
        program.into(),
        Some(args.clone()),
        Some(".CodePapr/apps/first".into()),
        url.clone(),
        None,
        None,
    )
    .unwrap();
    assert!(first.started && other.started && ordinary.started);
    assert!(!start("first").started);
    let listed = || list_background_processes(Some(root.clone())).unwrap();
    let before = listed();
    assert_eq!(before.len(), 3);
    let owned = before
        .iter()
        .find(|item| Some(item.pid) == first.pid)
        .unwrap();
    let original = before
        .iter()
        .find(|item| Some(item.pid) == ordinary.pid)
        .unwrap();
    assert_eq!(
        owned.app_dir.as_deref(),
        fs::canonicalize(&first_dir).unwrap().to_str()
    );
    assert_eq!(
        serde_json::to_value(original).unwrap().get("appDir"),
        Some(&serde_json::Value::Null)
    );
    assert_eq!(
        stop_app_background_processes(&first_dir.join(".")).unwrap(),
        1
    );
    assert_eq!(stop_app_background_processes(&first_dir).unwrap(), 0);
    let remaining = listed();
    assert_eq!(remaining.len(), 2);
    assert!(remaining.iter().any(|item| Some(item.pid) == other.pid));
    assert!(remaining.iter().any(|item| Some(item.pid) == ordinary.pid));
    assert_eq!(stop_app_background_processes(&other_dir).unwrap(), 1);
    assert_eq!(listed().len(), 1);
}
