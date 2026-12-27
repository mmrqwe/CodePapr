//! Remember only opaque IDs. A lost host cannot cancel its own prompts and
//! must never clear the prompts already queued by a replacement connection.
use codepapr_core::mcp_host::{MCP_CONFIRM_CANCEL_EVENT, MCP_CONFIRM_REQUEST_EVENT};
use codepapr_core::shared::lock;
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Mutex};

#[derive(Default)]
pub(super) struct PendingPrompts(Mutex<HashSet<String>>);

impl PendingPrompts {
    pub(super) fn observe(&self, event: &str, payload: &Value) {
        match event {
            MCP_CONFIRM_REQUEST_EVENT => {
                if let Some(id) = payload["requestId"].as_str() {
                    lock(&self.0).insert(id.to_owned());
                }
            }
            MCP_CONFIRM_CANCEL_EVENT => self.finished(payload),
            _ => {}
        }
    }

    pub(super) fn finished(&self, payload: &Value) {
        if let Some(id) = payload["requestId"].as_str() {
            lock(&self.0).remove(id);
        }
    }

    pub(super) fn disconnected(&self, mut emit: impl FnMut(&str, Value)) {
        let outstanding = std::mem::take(&mut *lock(&self.0));
        for id in outstanding {
            emit(MCP_CONFIRM_CANCEL_EVENT, json!({ "requestId": id }));
        }
    }
}

#[test]
fn lost_host_cancels_only_its_unanswered_prompts() {
    let previous = PendingPrompts::default();
    let replacement = PendingPrompts::default();
    for id in ["answered", "cancelled", "pending"] {
        previous.observe(
            MCP_CONFIRM_REQUEST_EVENT,
            &json!({"requestId": id, "arguments": {}}),
        );
    }
    replacement.observe(MCP_CONFIRM_REQUEST_EVENT, &json!({"requestId":"next"}));
    previous.finished(&json!({"requestId":"answered"}));
    previous.observe(MCP_CONFIRM_CANCEL_EVENT, &json!({"requestId":"cancelled"}));
    let mut events = Vec::new();
    previous.disconnected(|event, payload| events.push(json!([event, payload])));
    previous.disconnected(|_, _| panic!("duplicate cancellation"));
    assert_eq!(
        events,
        [json!([MCP_CONFIRM_CANCEL_EVENT, {"requestId":"pending"}])]
    );
    replacement.disconnected(|_, payload| events.push(payload));
    assert_eq!(events.last(), Some(&json!({"requestId":"next"})));
}
