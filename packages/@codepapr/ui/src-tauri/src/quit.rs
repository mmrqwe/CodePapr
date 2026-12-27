use serde::Deserialize;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use tauri::{AppHandle, Emitter, Listener, Manager};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};

static EXITING: AtomicBool = AtomicBool::new(false);
static REQUEST: AtomicU32 = AtomicU32::new(1);

#[derive(Deserialize)]
struct Receipt {
    request: u32,
    ok: bool,
    #[serde(default)]
    unsent: bool,
    lang: String,
}

fn receipt_for(payload: &str, request: u32) -> Option<Receipt> {
    let receipt: Receipt = serde_json::from_str(payload).ok()?;
    (receipt.request == request).then_some(receipt)
}

/// Keep the main event loop free for the final IPC writes. A retry must not
/// accept a late success for an older snapshot.
pub fn request(app: &AppHandle) {
    if EXITING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    let request = REQUEST.fetch_add(1, Ordering::Relaxed);
    let (done, mut flushed) = tokio::sync::mpsc::channel(1);
    let listener = app.listen("codepapr:flush-complete", move |event| {
        if let Some(receipt) = receipt_for(event.payload(), request) {
            let _ = done.try_send(receipt);
        }
    });
    let requested = app
        .emit_to("main", "codepapr:flush-settings", request)
        .is_ok();
    tauri::async_runtime::spawn(async move {
        let receipt = if requested {
            tokio::time::timeout(std::time::Duration::from_secs(5), flushed.recv())
                .await
                .ok()
                .flatten()
        } else {
            None
        };
        app.unlisten(listener);
        if let Some(warning) = quit_warning(receipt.as_ref()) {
            confirm_unsaved(&app, warning);
        } else {
            app.exit(0);
        }
    });
}

struct Warning {
    message: &'static str,
    retry: Option<&'static str>,
    discard: &'static str,
    cancel: &'static str,
}

fn quit_warning(receipt: Option<&Receipt>) -> Option<Warning> {
    let lang = receipt.map(|r| r.lang.as_str());
    // Drafts and queued messages live only in the editor. Saving the project
    // again cannot preserve them, so don't offer a misleading retry action.
    if receipt.is_some_and(|r| r.unsent) {
        let (message, discard, cancel) = match lang {
            Some("en") => (
                "Quitting will discard unsaved edits, drafts, attachments and queued messages.",
                "Discard and quit",
                "Keep editing",
            ),
            Some("zh-TW") => (
                "結束程式後，未儲存的編輯內容、未送出的草稿、附件和排隊訊息都會遺失。",
                "放棄並結束",
                "繼續編輯",
            ),
            _ => (
                "退出后，未保存的编辑内容、未发送的草稿、附件和排队消息都会丢失。",
                "放弃并退出",
                "继续编辑",
            ),
        };
        return Some(Warning {
            message,
            retry: None,
            discard,
            cancel,
        });
    }
    if receipt.is_some_and(|r| r.ok) {
        return None;
    }
    let (message, retry, discard, cancel) = match lang {
        Some("en") => (
            "Some changes could not be saved. Quitting now will discard unsaved changes and any unsent messages.",
            "Retry saving", "Quit without saving", "Cancel",
        ),
        Some("zh-TW") => (
            "部分變更未能儲存。現在結束程式會遺失尚未儲存的內容與未送出的訊息。",
            "重試儲存", "放棄變更並結束", "取消",
        ),
        Some(_) => (
            "部分更改未能保存。现在退出会丢失尚未保存的内容和未发送的消息。",
            "重试保存", "放弃更改并退出", "取消",
        ),
        None => (
            "尚未确认保存完成，退出可能丢失更改。\nSaving has not finished. Quitting may discard changes.",
            "重试 / Retry", "仍然退出 / Quit anyway", "取消 / Cancel",
        ),
    };
    Some(Warning {
        message,
        retry: Some(retry),
        discard,
        cancel,
    })
}

fn confirm_unsaved(app: &AppHandle, warning: Warning) {
    let Some(window) = app.get_webview_window("main") else {
        app.exit(0);
        return;
    };
    let Warning {
        message,
        retry,
        discard,
        cancel,
    } = warning;
    let buttons = match retry {
        Some(label) => {
            MessageDialogButtons::YesNoCancelCustom(label.into(), discard.into(), cancel.into())
        }
        None => MessageDialogButtons::OkCancelCustom(discard.into(), cancel.into()),
    };
    let handle = app.clone();
    app.dialog()
        .message(message)
        .title("CodePapr")
        .parent(&window)
        .kind(MessageDialogKind::Warning)
        .buttons(buttons)
        .show_with_result(move |choice| {
            if choice == MessageDialogResult::Custom(discard.into()) {
                handle.exit(0);
                return;
            }
            EXITING.store(false, Ordering::SeqCst);
            if retry.is_some_and(|label| choice == MessageDialogResult::Custom(label.into())) {
                request(&handle);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delayed_and_incomplete_receipts_cannot_close_a_later_window() {
        let saved = r#"{"request":7,"ok":true,"lang":"en"}"#;
        assert!(receipt_for(saved, 8).is_none());
        assert!(receipt_for("null", 7).is_none());
        assert!(receipt_for(r#"{"request":7,"lang":"en"}"#, 7).is_none());
        assert!(receipt_for(saved, 7).unwrap().ok);
        let failure = r#"{"request":8,"ok":false,"lang":"zh-TW"}"#;
        assert!(!receipt_for(failure, 8).unwrap().ok);
    }

    #[test]
    fn only_a_successful_receipt_without_drafts_can_quit_silently() {
        let mut receipt = receipt_for(r#"{"request":7,"ok":true,"lang":"en"}"#, 7).unwrap();
        assert!(quit_warning(Some(&receipt)).is_none());
        assert!(quit_warning(None).unwrap().retry.is_some());
        receipt.ok = false;
        assert!(quit_warning(Some(&receipt)).unwrap().retry.is_some());
        for (lang, keep) in [
            ("zh-CN", "继续编辑"),
            ("en", "Keep editing"),
            ("zh-TW", "繼續編輯"),
        ] {
            let json = serde_json::json!({"request":7,"ok":false,"unsent":true,"lang":lang});
            let mut draft = receipt_for(&json.to_string(), 7).unwrap();
            let warning = quit_warning(Some(&draft)).unwrap();
            assert_eq!(warning.cancel, keep);
            assert_ne!(warning.discard, warning.cancel);
            assert!(warning.retry.is_none());
            draft.ok = true;
            assert!(quit_warning(Some(&draft)).is_some());
        }
    }
}
