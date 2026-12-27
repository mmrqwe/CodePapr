//! 普通命令只互斥同一工作区，退出时可直接取走仍在忙碌的 Chrome 句柄。
use codepapr_core::shared::lock;
use std::{
    collections::HashMap,
    sync::{mpsc, Arc, Mutex, Weak},
    time::Duration,
};

const CLOSING: &str = "应用正在退出，无法操作浏览页";

struct Entry<T> {
    gate: Weak<Mutex<()>>,
    owner: Option<Arc<T>>,
}

type Entries<T> = HashMap<String, Entry<T>>;

pub(super) struct PageRegistry<T>(Mutex<Option<Entries<T>>>);

impl<T> PageRegistry<T> {
    pub(super) fn new() -> Self {
        Self(Mutex::new(Some(HashMap::new())))
    }

    pub(super) fn run<R>(
        &self,
        key: &str,
        operation: impl FnOnce(Option<Arc<T>>) -> Result<R, String>,
    ) -> Result<R, String> {
        let gate = {
            let mut state = lock(&self.0);
            let entries = state.as_mut().ok_or(CLOSING)?;
            entries.retain(|_, e| e.owner.is_some() || e.gate.strong_count() != 0);
            let entry = entries.entry(key.to_owned()).or_insert_with(|| Entry {
                gate: Weak::new(),
                owner: None,
            });
            entry.gate.upgrade().unwrap_or_else(|| {
                let gate = Arc::new(Mutex::new(()));
                entry.gate = Arc::downgrade(&gate);
                gate
            })
        };
        let _operation = lock(&gate);
        // 排队期间页面可能被替换或关闭，拿到操作锁后再取当前实例。
        let owner = lock(&self.0).as_ref().ok_or(CLOSING)?[key].owner.clone();
        operation(owner)
    }

    /// 仅由同一工作区的 run 调用，及时登记正在初始化的浏览器。
    pub(super) fn set(&self, key: &str, owner: Option<Arc<T>>) -> Result<(), String> {
        let old = {
            let mut state = lock(&self.0);
            let entry = state.as_mut().and_then(|m| m.get_mut(key)).ok_or(CLOSING)?;
            std::mem::replace(&mut entry.owner, owner)
        };
        // Browser::drop 可能调用 CDP，不能占用注册表锁。
        drop(old);
        Ok(())
    }
}

impl<T: Send + Sync + 'static> PageRegistry<T> {
    pub(super) fn shutdown(&self, timeout: Duration, stop: fn(&T)) {
        let Some(entries) = lock(&self.0).take() else {
            return;
        };
        let (done, wait) = mpsc::channel::<()>();
        for owner in entries.into_values().filter_map(|entry| entry.owner) {
            let signal = done.clone();
            std::thread::spawn(move || {
                stop(&owner);
                drop(owner);
                drop(signal);
            });
        }
        // 所有发送端释放后立即返回。即使系统清理命令或析构卡死，也只等一次。
        drop(done);
        let _ = wait.recv_timeout(timeout);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    const LIMIT: Duration = Duration::from_secs(2);

    #[test]
    fn only_requests_for_the_same_page_wait_and_they_see_the_latest_session() {
        let pages = PageRegistry::new();
        thread::scope(|scope| {
            let (entered, ready) = mpsc::channel();
            let (release, held) = mpsc::channel();
            let registry = &pages;
            scope.spawn(move || {
                registry
                    .run("a", |_| {
                        entered.send(()).unwrap();
                        held.recv_timeout(LIMIT).unwrap();
                        registry.set("a", Some(Arc::new(42)))
                    })
                    .unwrap()
            });
            ready.recv_timeout(LIMIT).unwrap();
            let (tx, rx) = mpsc::channel();
            scope.spawn(move || {
                registry
                    .run("a", |owner| {
                        tx.send(owner).unwrap();
                        Ok(())
                    })
                    .unwrap()
            });
            pages
                .run("b", |owner| {
                    assert!(owner.is_none());
                    Ok(())
                })
                .unwrap();
            assert!(rx.recv_timeout(Duration::from_millis(50)).is_err());
            release.send(()).unwrap();
            assert_eq!(rx.recv_timeout(LIMIT).unwrap().as_deref(), Some(&42));
        });
    }

    #[test]
    fn a_busy_page_cannot_block_shutdown() {
        struct Browser {
            stopped: mpsc::Sender<()>,
            cleanup: Mutex<mpsc::Receiver<()>>,
        }
        let pages = PageRegistry::new();
        let (stopped, signal) = mpsc::channel();
        let (finish, cleanup) = mpsc::channel();
        let browser = Arc::new(Browser {
            stopped,
            cleanup: Mutex::new(cleanup),
        });
        thread::scope(|scope| {
            let (entered, ready) = mpsc::channel();
            let (release, held) = mpsc::channel();
            let registry = &pages;
            scope.spawn(move || {
                registry
                    .run("busy", |_| {
                        registry.set("busy", Some(browser.clone()))?;
                        entered.send(()).unwrap();
                        held.recv_timeout(LIMIT).unwrap();
                        assert!(registry.set("busy", Some(browser)).is_err());
                        Ok(())
                    })
                    .unwrap()
            });
            ready.recv_timeout(LIMIT).unwrap();
            let (tx, rx) = mpsc::channel();
            scope.spawn(move || {
                registry.shutdown(Duration::from_millis(30), |browser| {
                    browser.stopped.send(()).unwrap();
                    let _ = lock(&browser.cleanup).recv_timeout(LIMIT);
                });
                tx.send(()).unwrap();
            });
            let ended = rx.recv_timeout(Duration::from_millis(500));
            let stopped = signal.recv_timeout(Duration::from_millis(500));
            finish.send(()).unwrap();
            release.send(()).unwrap();
            assert!(ended.is_ok(), "shutdown waited for the page or its cleanup");
            assert!(stopped.is_ok(), "busy page wasn't included in shutdown");
            assert!(registry.run("new", |_| Ok(())).is_err());
        });
    }
}
