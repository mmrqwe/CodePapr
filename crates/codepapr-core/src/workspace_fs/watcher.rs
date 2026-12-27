//! Native recursive file watcher for the workspace tree.
//!
//! Replaces the previous 1.5s polling of `list_workspace_files`. The OS-level
//! watcher (FSEvents on macOS, inotify on Linux, ReadDirectoryChangesW on
//! Windows) notifies a callback whenever something under the workspace changes.
//! A 300ms debounce coalesces bursts (e.g. a `git checkout` touching many files)
//! into a single refresh signal, and events whose path touches an ignored directory
//! (`node_modules`, `target`, `.git`) are dropped before signalling so dependency
//! churn stays quiet.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::thread;
use std::time::{Duration, Instant};

use notify::{event::ModifyKind, Config, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::json;

use super::{
    is_generic_ignored_dir, path_touches_codepapr_content, path_touches_ignored_dir,
    should_ignore_file,
};
use crate::events::SharedEventSink;
use crate::shared::{canonical_workspace, lock, run_blocking_workspace_task};

const DEBOUNCE_QUIET: Duration = Duration::from_millis(300);
const MAX_REFRESH_DELAY: Duration = Duration::from_secs(2);
pub const WORKSPACE_CHANGED_EVENT: &str = "workspace-files-changed";
type OnChanged = Arc<dyn Fn() + Send + Sync + 'static>;

struct WatcherHandle {
    // The native watcher owns the only sender. Dropping it wakes the worker.
    _watcher: RecommendedWatcher,
    root: PathBuf,
    id: u64,
    on_changed: OnChanged,
}

#[derive(Default)]
struct WatcherState {
    revision: u64,
    closed: bool,
    active: Option<WatcherHandle>,
}

impl WatcherState {
    fn next_revision(&mut self) -> u64 {
        self.revision = self.revision.wrapping_add(1);
        self.revision
    }

    fn ensure_current(&self, revision: u64) -> Result<(), String> {
        if self.revision != revision {
            return Err("工作区监听已被取消或替换".into());
        }
        Ok(())
    }
}

/// One subscription per host connection. A client may switch roots, but its
/// stop and disconnect never affect another client's watcher or event sink.
#[derive(Default)]
pub struct WorkspaceWatcher {
    state: Arc<Mutex<WatcherState>>,
}

impl WorkspaceWatcher {
    fn reserve(&self) -> Result<u64, String> {
        let mut state = lock(&self.state);
        if state.closed {
            return Err("工作区监听连接已关闭".into());
        }
        Ok(state.next_revision())
    }

    pub async fn start(&self, path: String, sink: SharedEventSink) -> Result<(), String> {
        let id = self.reserve()?;
        let state = self.state.clone();
        run_blocking_workspace_task(move || install(&state, id, path, notify_sink(sink))).await
    }

    pub fn stop(&self) {
        self.clear(false);
    }

    pub fn close(&self) {
        self.clear(true);
    }

    fn clear(&self, close: bool) {
        let mut state = lock(&self.state);
        state.closed |= close;
        state.next_revision();
        let previous = state.active.take();
        drop(state);
        drop(previous);
    }
}

fn default_watcher() -> &'static WorkspaceWatcher {
    static WATCHER: OnceLock<WorkspaceWatcher> = OnceLock::new();
    WATCHER.get_or_init(WorkspaceWatcher::default)
}

fn notify_sink(sink: SharedEventSink) -> OnChanged {
    Arc::new(move || sink.emit(WORKSPACE_CHANGED_EVENT, json!({})))
}

fn should_refresh(root: &Path, event: &notify::Event) -> bool {
    if event.need_rescan() {
        return true;
    }
    if event.kind.is_access() {
        return false;
    }
    let name_changed = matches!(
        event.kind,
        EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_))
    );
    event.paths.iter().any(|path| {
        // An ancestor outside the workspace can itself be named build or target.
        let relative = path.strip_prefix(root).unwrap_or(path);
        let visible =
            if relative.starts_with(".CodePapr") && path_touches_codepapr_content(relative) {
                relative.strip_prefix(".CodePapr").unwrap_or(relative)
            } else {
                relative
            };
        // The tree lists the build directory itself, but not its contents.
        let name = visible.file_name().and_then(|name| name.to_str());
        let check = if name_changed && name.is_some_and(is_generic_ignored_dir) {
            visible.parent().unwrap_or(visible)
        } else {
            visible
        };
        !path_touches_ignored_dir(check) && !name.is_some_and(should_ignore_file)
    })
}

fn debounce(owner: Weak<Mutex<WatcherState>>, id: u64, events: Receiver<()>) {
    while events.recv().is_ok() {
        // Continuous writes may never produce a quiet interval. Use a
        // deadline even when there is already another event in the channel.
        let start = Instant::now();
        loop {
            let remaining = MAX_REFRESH_DELAY.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                break;
            }
            match events.recv_timeout(DEBOUNCE_QUIET.min(remaining)) {
                Ok(()) => continue,
                Err(RecvTimeoutError::Disconnected) => return,
                Err(RecvTimeoutError::Timeout) => break,
            }
        }
        let callback = owner.upgrade().and_then(|state| {
            lock(&state)
                .active
                .as_ref()
                .filter(|active| active.id == id)
                .map(|active| active.on_changed.clone())
        });
        let Some(callback) = callback else { return };
        callback();
    }
}

pub fn start_workspace_watcher_impl(
    workspace_path: String,
    on_changed: OnChanged,
) -> Result<(), String> {
    let watcher = default_watcher();
    install(
        &watcher.state,
        watcher.reserve()?,
        workspace_path,
        on_changed,
    )
}

fn install(
    owner: &Arc<Mutex<WatcherState>>,
    id: u64,
    workspace_path: String,
    on_changed: OnChanged,
) -> Result<(), String> {
    // Canonicalising paths and installing recursive OS watches can be slow.
    // A stop or a newer request during either operation must win.
    let root = canonical_workspace(&workspace_path);
    let previous = {
        let mut state = lock(owner);
        state.ensure_current(id)?;
        if let (Ok(path), Some(active)) = (&root, &mut state.active) {
            if path == &active.root {
                let previous = std::mem::replace(&mut active.on_changed, on_changed);
                drop(state);
                drop(previous);
                return Ok(());
            }
        }
        state.active.take()
    };
    drop(previous);

    let root = root?;
    let watched = root.clone();
    let (signal, events) = sync_channel(1);
    let mut watcher = RecommendedWatcher::new(
        move |result: Result<notify::Event, notify::Error>| {
            if result.is_ok_and(|event| should_refresh(&watched, &event)) {
                // A queued signal already covers this burst. Never block notify.
                let _ = signal.try_send(());
            }
        },
        Config::default(),
    )
    .map_err(|err| format!("启动文件监听失败: {err}"))?;
    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|err| format!("监听工作区失败: {err}"))?;

    let mut state = lock(owner);
    state.ensure_current(id)?;
    let owner = Arc::downgrade(owner);
    thread::Builder::new()
        .name("workspace-watcher".into())
        .spawn(move || debounce(owner, id, events))
        .map_err(|err| format!("启动文件监听线程失败: {err}"))?;
    state.active = Some(WatcherHandle {
        _watcher: watcher,
        root,
        id,
        on_changed,
    });
    Ok(())
}

pub fn stop_workspace_watcher_impl() {
    default_watcher().stop();
}

pub fn stop_workspace_watcher() -> Result<(), String> {
    stop_workspace_watcher_impl();
    Ok(())
}

pub fn start_workspace_watcher(
    workspace_path: String,
    sink: SharedEventSink,
) -> Result<(), String> {
    start_workspace_watcher_impl(workspace_path, notify_sink(sink))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers::TestWorkspace;
    use notify::{
        event::{CreateKind, Flag, RemoveKind, RenameMode},
        Event,
    };
    use std::fs;
    use std::sync::mpsc::channel;

    #[test]
    fn visible_content_does_not_unignore_nested_build_outputs() {
        let root = Path::new("workspace");
        let visible = |relative: &str| {
            should_refresh(
                root,
                &Event::new(EventKind::Any).add_path(root.join(relative)),
            )
        };
        assert!(visible(".CodePapr/apps/demo/main.ts"));
        assert!(visible(".CodePapr/skills/docs/SKILL.md"));
        assert!(visible(".vscode/settings.json"));
        assert!(!visible("docs/Thumbs.db"));
        assert!(!visible(
            ".CodePapr/apps/demo/node_modules/library/index.js"
        ));
        assert!(!visible(".CodePapr/project.sqlite-wal"));
        assert!(!visible(".git/index"));
        for kind in [
            EventKind::Create(CreateKind::Folder),
            EventKind::Remove(RemoveKind::Folder),
            EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
        ] {
            let changed = |relative: &str| {
                should_refresh(root, &Event::new(kind).add_path(root.join(relative)))
            };
            assert!(changed("target"));
            assert!(changed(".CodePapr/apps/demo/dist"));
            assert!(!changed("target/debug"));
            assert!(!changed("target/debug/build"));
            assert!(!changed(".git"));
            assert!(!changed(".CodePapr"));
        }
        assert!(should_refresh(
            root,
            &Event::new(EventKind::Other).set_flag(Flag::Rescan)
        ));
    }

    #[test]
    fn superseded_start_cannot_install_a_watcher() {
        let ws = TestWorkspace::new("watcher-cancelled");
        let watcher = WorkspaceWatcher::default();
        let install_at = |id| install(&watcher.state, id, ws.workspace_arg(), Arc::new(|| {}));
        let old = watcher.reserve().unwrap();
        let current = watcher.reserve().unwrap();
        assert!(install_at(old).is_err());
        install_at(current).unwrap();
        let pending = watcher.reserve().unwrap();
        watcher.close();
        assert!(install_at(pending).is_err());
        assert!(watcher.reserve().is_err());
        assert!(lock(&watcher.state).active.is_none());
    }

    #[test]
    fn continuous_changes_refresh_before_the_writer_stops() {
        let ws = TestWorkspace::new("watcher-stream");
        let watcher = WorkspaceWatcher::default();
        let (send, receive) = channel();
        install(
            &watcher.state,
            watcher.reserve().unwrap(),
            ws.workspace_arg(),
            Arc::new(move || {
                let _ = send.send(());
            }),
        )
        .unwrap();
        // A running log or generator never gives the watcher 300ms of quiet.
        let start = std::time::Instant::now();
        loop {
            fs::write(ws.file_path("heartbeat.txt"), b"update").unwrap();
            if receive.recv_timeout(Duration::from_millis(60)).is_ok() {
                break;
            }
            assert!(start.elapsed() < Duration::from_secs(4), "refresh starved");
        }
        fs::write(ws.file_path("pending.txt"), b"pending").unwrap();
        watcher.stop();
        assert_eq!(
            receive.recv_timeout(Duration::from_secs(1)),
            Err(RecvTimeoutError::Disconnected)
        );
    }

    #[test]
    fn native_watcher_filters_relative_to_the_root_reuses_it_and_stops_cleanly() {
        struct Cleanup;
        impl Drop for Cleanup {
            fn drop(&mut self) {
                stop_workspace_watcher_impl();
            }
        }
        let ws = TestWorkspace::new("watcher");
        let root = ws.file_path("build/workspace");
        fs::create_dir_all(&root).unwrap();
        let _cleanup = Cleanup;
        let watch = |path: &Path, label: &'static str| {
            let (send, receive) = channel();
            start_workspace_watcher_impl(
                path.to_string_lossy().into_owned(),
                Arc::new(move || {
                    let _ = send.send(label);
                }),
            )
            .unwrap();
            receive
        };
        let first = watch(&root, "first");
        fs::write(root.join("visible.txt"), "added").unwrap();
        assert_eq!(first.recv_timeout(Duration::from_secs(3)).unwrap(), "first");
        let watcher_id = || lock(&default_watcher().state).active.as_ref().unwrap().id;
        let original = watcher_id();
        let second = watch(&root.join("."), "second");
        assert_eq!(watcher_id(), original);
        fs::write(root.join("visible.txt"), "updated").unwrap();
        assert_eq!(
            second.recv_timeout(Duration::from_secs(3)).unwrap(),
            "second"
        );
        assert_eq!(
            first.recv_timeout(Duration::from_secs(1)),
            Err(RecvTimeoutError::Disconnected)
        );
        fs::create_dir(root.join("target")).unwrap();
        assert_eq!(
            second.recv_timeout(Duration::from_secs(3)).unwrap(),
            "second"
        );

        let other = ws.file_path("target/other");
        fs::create_dir_all(&other).unwrap();
        fs::write(root.join("pending.txt"), "new").unwrap();
        let third = watch(&other, "third");
        assert_ne!(watcher_id(), original);
        fs::write(other.join("visible.txt"), "new").unwrap();
        assert_eq!(third.recv_timeout(Duration::from_secs(3)).unwrap(), "third");
        assert_eq!(
            second.recv_timeout(Duration::from_secs(1)),
            Err(RecvTimeoutError::Disconnected)
        );

        fs::write(other.join("pending.txt"), "new").unwrap();
        let pending = default_watcher().reserve().unwrap();
        stop_workspace_watcher_impl();
        assert!(lock(&default_watcher().state)
            .ensure_current(pending)
            .is_err());
        assert_eq!(
            third.recv_timeout(Duration::from_secs(1)),
            Err(RecvTimeoutError::Disconnected)
        );
    }
}
