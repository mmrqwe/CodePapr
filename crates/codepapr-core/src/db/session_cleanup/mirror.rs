//! Known fields in the old desktop JSON. Unknown fields and other sessions
//! belong to their original writers and must survive a selective deletion.
use super::Erase;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const MAPS: &[&str] = &[
    "sessionMessages",
    "sessionTodoLists",
    "sessionConversationStats",
    "sessionCumulativeStats",
];
pub(super) const META: &[&str] = &[
    "active_session_id",
    "session_todo_lists",
    "session_conversation_stats",
    "session_cumulative_stats",
    "session_active_characters",
];

/// Map each referenced session ID to its creation time when present.
pub(super) fn owners(copy: &Value) -> HashMap<String, Option<i64>> {
    let mut ids = HashMap::new();
    if let Some(active) = copy["activeSessionId"].as_str() {
        ids.insert(active.to_owned(), None);
    }
    for &field in MAPS {
        if let Some(map) = copy[field].as_object() {
            ids.extend(map.keys().map(|id| (id.clone(), None)));
        }
    }
    if let Some(anchors) = copy["messageCheckpoints"].as_object() {
        for anchor in anchors.values() {
            if let Some(owner) = anchor["sessionId"].as_str() {
                ids.insert(owner.to_owned(), None);
            }
        }
    }
    if let Some(rows) = copy["sessions"].as_array() {
        for row in rows {
            if let Some(id) = row["id"].as_str() {
                ids.insert(id.to_owned(), row["createdAt"].as_i64());
            }
        }
    }
    ids
}

pub(super) fn erase(state: &mut Value, id: &str, scope: Erase) -> bool {
    let deleted = scope == Erase::Session;
    let mut changed = false;
    if deleted {
        if let Some(rows) = state.get_mut("sessions").and_then(Value::as_array_mut) {
            let before = rows.len();
            rows.retain(|session| session["id"].as_str() != Some(id));
            changed |= before != rows.len();
        }
    }
    if state["activeSessionId"].as_str() == Some(id) {
        if deleted {
            state["activeSessionId"] = Value::Null;
            changed = true;
        }
        if let Some(object) = state.as_object_mut() {
            changed |= object.remove("conversationStats").is_some();
        }
    }
    // Legacy anchors can be strings keyed by message ID, with no session ID.
    // Only remove a string anchor if its owner can be established from the copy.
    if state["messageCheckpoints"].is_object() {
        let ids: HashSet<String> = state["sessionMessages"][id]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| m["id"].as_str().map(str::to_owned))
            .collect();
        if let Some(anchors) = state["messageCheckpoints"].as_object_mut() {
            let before = anchors.len();
            anchors.retain(|key, value| match value["sessionId"].as_str() {
                Some(owner) => owner != id,
                None => !ids.contains(key),
            });
            changed |= before != anchors.len();
        }
    }
    for &field in MAPS {
        let Some(map) = state.get_mut(field).and_then(Value::as_object_mut) else {
            continue;
        };
        if field == "sessionMessages" && !deleted {
            if let Some(messages) = map.get_mut(id) {
                if !messages.as_array().is_some_and(Vec::is_empty) {
                    *messages = Value::Array(Vec::new());
                    changed = true;
                }
            }
        } else {
            changed |= map.remove(id).is_some();
        }
    }
    changed
}

// Some old versions stored plain strings. Leave unrecognized values intact.
pub(super) fn scrub_meta(
    key: &str,
    raw: &str,
    mut action: impl FnMut(&str) -> Result<Option<Erase>, String>,
) -> Result<Option<String>, String> {
    if key == "active_session_id" {
        let saved = serde_json::from_str::<String>(raw);
        let id = saved.as_deref().unwrap_or(raw);
        return Ok((action(id)? == Some(Erase::Session)).then(|| "null".into()));
    }
    let Ok(mut value) = serde_json::from_str::<Value>(raw) else {
        return Ok(None);
    };
    let mut changed = false;
    if key == "pending_restore_undos" {
        if let Some(entries) = value.as_array_mut() {
            for n in (0..entries.len()).rev() {
                if let Some(id) = entries[n]["sessionId"].as_str() {
                    if action(id)?.is_some() {
                        entries.remove(n);
                        changed = true;
                    }
                }
            }
        }
    } else if let Some(map) = value.as_object_mut() {
        let mut removed = Vec::new();
        for id in map.keys() {
            if let Some(scope) = action(id)? {
                if scope == Erase::Session || key != "session_active_characters" {
                    removed.push(id.clone());
                }
            }
        }
        changed = !removed.is_empty();
        for id in removed {
            map.remove(&id);
        }
    }
    Ok(changed.then(|| value.to_string()))
}
