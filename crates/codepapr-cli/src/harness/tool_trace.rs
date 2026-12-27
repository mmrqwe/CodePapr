//! Produce the event log and result statistics from the same tool lifecycle.
use super::events::{frame_to_lines, EventWriter};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::time::Instant;

struct Call {
    name: String,
    started: Instant,
    // Empty arguments can be a provider placeholder or a genuine no-arg
    // tool. Hold that start until execution, cancellation or retry decides.
    placeholder: Option<Value>,
}

#[derive(Default)]
pub struct ToolTrace {
    active: BTreeMap<String, Call>,
    finished: HashSet<String>,
    round: Option<u64>,
    pub completed: Vec<(String, bool, u128)>,
}

impl ToolTrace {
    pub fn frame(&mut self, events: &mut EventWriter, message: &Value) {
        // Gateways may number calls from zero in every model response. Some
        // sidecars only send the round-complete event before tool execution.
        let event = &message["event"];
        let round = event["round"].as_u64();
        if round.is_some()
            && round != self.round
            && message["type"] == "stream"
            && matches!(
                event["type"].as_str(),
                Some("assistant-round-start" | "assistant-round-complete")
            )
        {
            self.finished.clear();
            self.round = round;
        }
        if !events.is_enabled()
            && !matches!(
                event["type"].as_str(),
                Some("tool-call-start" | "tool-call-end" | "stream-restart")
            )
        {
            return;
        }
        for line in self.filter(frame_to_lines(message)) {
            events.line(line);
        }
    }

    fn filter(&mut self, lines: Vec<Value>) -> Vec<Value> {
        let mut out = Vec::with_capacity(lines.len());
        for line in lines {
            let id = line["toolCallId"].as_str().unwrap_or("");
            match line["type"].as_str() {
                Some("message.restart") => {
                    self.active.retain(|_, call| call.placeholder.is_none());
                }
                Some("tool.start") if !id.is_empty() => {
                    if self.finished.contains(id) {
                        continue;
                    }
                    let name = line["toolName"].as_str().unwrap_or("unknown");
                    let empty = line["arguments"].is_null()
                        || line["arguments"]
                            .as_object()
                            .is_some_and(|args| args.is_empty());
                    if let Some(call) = self.active.get_mut(id) {
                        if empty || call.placeholder.is_none() {
                            continue;
                        }
                        call.name = name.to_owned();
                        call.placeholder = None;
                    } else {
                        let mut call = Call {
                            name: name.to_owned(),
                            started: Instant::now(),
                            placeholder: None,
                        };
                        let id = id.to_owned();
                        if empty {
                            call.placeholder = Some(line);
                            self.active.insert(id, call);
                            continue;
                        }
                        self.active.insert(id, call);
                    }
                }
                Some("tool.end") if !id.is_empty() => {
                    if !self.finished.insert(id.to_owned()) {
                        continue;
                    }
                    if let Some(call) = self.active.remove(id) {
                        if let Some(start) = call.placeholder {
                            out.push(start);
                        }
                        self.completed.push((
                            call.name,
                            line["success"].as_bool().unwrap_or(true),
                            call.started.elapsed().as_millis(),
                        ));
                    }
                }
                _ => {}
            }
            out.push(line);
        }
        out
    }

    /// Every announced start needs a matching end, even if Node stopped.
    pub fn finish(&mut self, reason: &str) -> Vec<Value> {
        let ends = self.active.iter().map(|(id, call)| json!({
            "type":"tool.end", "toolCallId":id, "toolName":call.name, "success":false,
            "errorPreview":format!("tool call not completed ({reason}), {}ms elapsed", call.started.elapsed().as_millis()),
        })).collect();
        self.filter(ends)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_call_ids_count_once_per_round_without_an_event_file() {
        let mut trace = ToolTrace::default();
        let mut events = EventWriter::null("fixture".into());
        for (round, name) in [(1, "read"), (2, "grep")] {
            let end =
                json!({"type":"tool-call-end", "toolCallId":"tool-call-0", "success":round == 1});
            for event in [
                json!({"type":"assistant-round-complete", "round":round, "hasToolCalls":true}),
                json!({"type":"tool-call-start", "toolName":name, "toolCallId":"tool-call-0", "arguments":{}}),
                end.clone(),
                end,
            ] {
                trace.frame(&mut events, &json!({"type":"stream", "event":event}));
            }
        }
        let calls: Vec<_> = trace
            .completed
            .iter()
            .map(|(name, ok, _)| (name.as_str(), *ok))
            .collect();
        assert_eq!(calls, [("read", true), ("grep", false)]);
    }

    #[test]
    fn deduper_prefers_full_arguments_start() {
        let mut d = ToolTrace::default();
        let placeholder = d.filter(vec![json!({
            "type": "tool.start", "toolCallId": "c1", "toolName": "grep", "arguments": {}
        })]);
        assert!(placeholder.is_empty(), "placeholder is deferred");
        let authoritative = d.filter(vec![json!({
            "type": "tool.start", "toolCallId": "c1", "toolName": "grep", "arguments": {"query": "x"}
        })]);
        assert_eq!(authoritative.len(), 1);
        assert_eq!(authoritative[0]["arguments"]["query"], "x");
        let rest = d.filter(vec![json!({
            "type": "tool.start", "toolCallId": "c1", "toolName": "grep", "arguments": {"query": "x"}
        })]);
        assert!(rest.is_empty(), "third start for the same id is dropped");
        let end = d.filter(vec![json!({
            "type": "tool.end", "toolCallId": "c1", "toolName": "grep", "success": true
        })]);
        assert_eq!(end.len(), 1);
        assert!(d.finish("timeout").is_empty());
    }

    #[test]
    fn deduper_flushes_placeholder_before_end_and_at_teardown() {
        let mut d = ToolTrace::default();
        d.filter(vec![json!({
            "type": "tool.start", "toolCallId": "c1", "toolName": "read", "arguments": {}
        })]);
        let end = d.filter(vec![json!({
            "type": "tool.end", "toolCallId": "c1", "toolName": "read", "success": false
        })]);
        assert_eq!(
            end[0]["type"], "tool.start",
            "start must be written before its end"
        );
        assert_eq!(end[1]["type"], "tool.end");

        let mut d = ToolTrace::default();
        d.filter(vec![json!({
            "type": "tool.start", "toolCallId": "c2", "toolName": "read", "arguments": {}
        })]);
        let flushed = d.finish("timeout");
        assert_eq!(flushed.len(), 2);
        assert_eq!(flushed[1]["type"], "tool.end");
        assert_eq!(flushed[1]["success"], false);
        assert!(d.finish("timeout").is_empty());
        assert_eq!(flushed[0]["toolCallId"], "c2");
    }

    #[test]
    fn restart_discards_only_unconfirmed_calls_and_end_is_idempotent() {
        let mut trace = ToolTrace::default();
        let end = json!({"type":"tool.end", "toolCallId":"real", "success":false});
        let lines = trace.filter(vec![
            json!({"type":"tool.start","toolName":"read","toolCallId":"real","arguments":{"path":"a"}}),
            json!({"type":"tool.start","toolName":"bash","toolCallId":"retry","arguments":{}}),
            json!({"type":"message.restart"}), end.clone(), end,
        ]);
        assert_eq!(lines.len(), 3);
        assert!(trace.finish("cancel").is_empty());
        assert_eq!(trace.completed.len(), 1);
        assert_eq!(trace.completed[0].0, "read");
        assert!(!trace.completed[0].1);
    }
}
