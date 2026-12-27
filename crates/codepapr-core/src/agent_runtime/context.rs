//! Context ownership follows the request, not the most recent chat on this pipe.
//! Deserialize only the fields native tools consume, skipping prompts, credentials
//! and potentially large message histories.
use crate::agent_runtime_tools::{
    FileVersions, RuntimeSearxngSettings, RuntimeSkillEntry, RuntimeToolContext,
};
use crate::shared::lock;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[cfg(test)]
mod tests;

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Search {
    searxng_enabled: bool,
    searxng_base_url: String,
    searxng_categories: String,
    searxng_time_range: String,
    searxng_language: String,
    searxng_safe_search: Option<f64>,
    searxng_engines: String,
}

impl From<Search> for RuntimeSearxngSettings {
    fn from(settings: Search) -> Self {
        Self {
            enabled: settings.searxng_enabled,
            base_url: settings.searxng_base_url.trim().into(),
            categories: settings.searxng_categories.trim().into(),
            time_range: settings.searxng_time_range.trim().into(),
            language: settings.searxng_language.trim().into(),
            safe_search: settings.searxng_safe_search.unwrap_or(1.0).clamp(0., 2.) as u8,
            engines: settings.searxng_engines.trim().into(),
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Runtime {
    mode: Option<String>,
    skill_definitions: Option<Vec<RuntimeSkillEntry>>,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Source {
    request_id: String,
    workspace_path: Option<String>,
    runtime: Runtime,
    mode: Option<String>,
    settings: Option<Search>,
    settings_override: Option<Search>,
}

impl Source {
    fn resolve(self, legacy: Option<&RuntimeToolContext>) -> RuntimeToolContext {
        RuntimeToolContext {
            workspace_path: self
                .workspace_path
                .or_else(|| legacy.map(|c| c.workspace_path.clone()))
                .unwrap_or_default(),
            mode: self
                .runtime
                .mode
                .or(self.mode)
                .filter(|mode| !mode.is_empty())
                .or_else(|| legacy.map(|c| c.mode.clone()))
                .unwrap_or_else(|| "agent".into()),
            searxng: self
                .settings
                .or(self.settings_override)
                .map(Into::into)
                .or_else(|| legacy.map(|c| c.searxng.clone()))
                .unwrap_or_default(),
            skill_catalog: self
                .runtime
                .skill_definitions
                .or_else(|| legacy.map(|c| c.skill_catalog.clone()))
                .unwrap_or_default(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Frame {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    request_id: String,
    #[serde(default)]
    payload: Source,
    context: Option<Source>,
}

pub(crate) struct TurnContext {
    pub tools: Arc<RuntimeToolContext>,
    pub versions: FileVersions,
}

#[derive(Clone, Copy, PartialEq)]
enum Role {
    Chat,
    App,
}

struct Turn {
    role: Role,
    // A cancelled ID cannot be reused until the sidecar acknowledges it.
    context: Option<Arc<TurnContext>>,
}

#[derive(Default)]
struct Requests {
    legacy: Option<Arc<RuntimeToolContext>>,
    harness: Option<Arc<RuntimeToolContext>>,
    active: HashMap<String, Turn>,
}

pub(crate) struct ToolContexts(Mutex<Option<Requests>>);

impl ToolContexts {
    pub(crate) fn new() -> Self {
        Self(Mutex::new(Some(Requests::default())))
    }

    pub(crate) fn close(&self) {
        *lock(&self.0) = None;
    }

    pub(crate) fn get(&self, id: &str) -> Option<Arc<TurnContext>> {
        lock(&self.0).as_ref()?.active.get(id)?.context.clone()
    }

    // Called under the stdin writer lock, before Node can send a tool request.
    pub(super) fn record(&self, line: &str) -> Result<Option<String>, String> {
        let Ok(Frame {
            kind,
            request_id,
            mut payload,
            context,
        }) = serde_json::from_str(line)
        else {
            return Ok(None);
        };
        let mut guard = lock(&self.0);
        let state = guard.as_mut().ok_or("agent runtime stopped")?;
        let (role, id, tools) = match kind.as_str() {
            "init" => {
                state.legacy = Some(Arc::new(payload.resolve(None)));
                return Ok(None);
            }
            "harness/init" => {
                state.harness = Some(Arc::new(payload.resolve(None)));
                return Ok(None);
            }
            "harness/run" => {
                let Some(tools) = state.harness.clone() else {
                    return Ok(None);
                };
                (Role::Chat, payload.request_id, tools)
            }
            "chat" => {
                let id = std::mem::take(&mut payload.request_id);
                (Role::Chat, id, Arc::new(payload.resolve(None)))
            }
            "run-app-agent" => {
                let tools = match context {
                    Some(source) => source.resolve(None),
                    None => payload.resolve(state.legacy.as_deref()),
                };
                (Role::App, request_id, Arc::new(tools))
            }
            "cancel-session" | "cancel-app-agent" => {
                let role = if kind == "cancel-session" {
                    Role::Chat
                } else {
                    Role::App
                };
                if let Some(turn) = state
                    .active
                    .get_mut(&request_id)
                    .filter(|turn| turn.role == role)
                {
                    turn.context = None;
                }
                return Ok(None);
            }
            _ => return Ok(None),
        };
        if id.is_empty() {
            return Ok(None);
        }
        if state.active.contains_key(&id) {
            return Err("agent request is already active".into());
        }
        if kind == "chat" {
            state.legacy = Some(tools.clone());
        }
        let context = Some(Arc::new(TurnContext {
            tools,
            versions: FileVersions::default(),
        }));
        state.active.insert(id.clone(), Turn { role, context });
        Ok(Some(id))
    }

    pub(super) fn discard(&self, id: &str) {
        if let Some(state) = lock(&self.0).as_mut() {
            state.active.remove(id);
        }
    }

    pub(super) fn complete(&self, kind: &str, id: &str) {
        let role = match kind {
            "result" | "error" | "cancelled" => Role::Chat,
            "app-agent-result" | "app-agent-error" => Role::App,
            _ => return,
        };
        if let Some(state) = lock(&self.0).as_mut() {
            if state.active.get(id).is_some_and(|turn| turn.role == role) {
                state.active.remove(id);
            }
        }
    }
}
