use crate::papr_runtime::manifest::PaprManifest;
use std::collections::HashMap;

#[cfg(test)]
use tests::APP_SETTINGS;

#[cfg(not(test))]
const APP_SETTINGS: PermissionStore = PermissionStore {
    load: codepapr_core::db::papr_load_permission_settings,
    replace: codepapr_core::db::papr_replace_permission_settings,
};

struct PermissionStore {
    load: fn() -> Result<Option<String>, String>,
    replace: fn(Option<&str>, &str) -> Result<bool, String>,
}

#[derive(serde::Deserialize)]
pub struct PermissionEdit {
    expected: AppPermissionSettings,
    desired: AppPermissionSettings,
}

impl PermissionStore {
    // Re-read when checking access. A second window can narrow permissions
    // without going through this process.
    fn read(&self) -> Result<(Option<String>, AppPermissionSettings), String> {
        let raw = (self.load)()?;
        let settings = raw
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|err| format!("解析 Papr 权限设置失败: {err}"))?
            .unwrap_or_default();
        Ok((raw, settings))
    }

    fn commit(&self, raw: Option<&str>, settings: &AppPermissionSettings) -> Result<bool, String> {
        let json = serde_json::to_string(settings)
            .map_err(|err| format!("序列化 Papr 权限设置失败: {err}"))?;
        (self.replace)(raw, &json)
    }

    // None acknowledges this draft (including a replay after a lost reply).
    // Some returns the actual settings for the dialog's three-way merge.
    fn update(&self, edit: &PermissionEdit) -> Result<Option<AppPermissionSettings>, String> {
        let (raw, latest) = self.read()?;
        if latest == edit.desired {
            return Ok(None);
        }
        if latest != edit.expected {
            return Ok(Some(latest));
        }
        if self.commit(raw.as_deref(), &edit.desired)? {
            return Ok(None);
        }
        Ok(Some(self.read()?.1))
    }
}

/// 本地（工作区）访问轴：none / read / write。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PaprLocalAccess {
    None,
    Read,
    Write,
}

/// 两轴权限：local × network。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaprAccess {
    pub local: PaprLocalAccess,
    pub network: bool,
}

impl PaprAccess {
    pub const NONE: Self = Self {
        local: PaprLocalAccess::None,
        network: false,
    };
}

/// 旧四档等级 → 两轴映射（迁移用）：
/// L0 → 无本地、无网络；L1 → 只读、无网络；L2 → 只读+网络；L3 → 读写执行+网络。
pub fn legacy_level_to_access(level: u8) -> PaprAccess {
    match level.min(3) {
        0 => PaprAccess::NONE,
        1 => PaprAccess {
            local: PaprLocalAccess::Read,
            network: false,
        },
        2 => PaprAccess {
            local: PaprLocalAccess::Read,
            network: true,
        },
        _ => PaprAccess {
            local: PaprLocalAccess::Write,
            network: true,
        },
    }
}

/// 两轴取交集（用户覆盖只能收窄，不能放大）。
pub fn intersect_access(a: PaprAccess, b: PaprAccess) -> PaprAccess {
    let rank = |l: PaprLocalAccess| match l {
        PaprLocalAccess::None => 0,
        PaprLocalAccess::Read => 1,
        PaprLocalAccess::Write => 2,
    };
    let local = if rank(a.local) < rank(b.local) {
        a.local
    } else {
        b.local
    };
    PaprAccess {
        local,
        network: a.network && b.network,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppPermissionSettings {
    pub default_local: PaprLocalAccess,
    pub default_network: bool,
    pub app_overrides: HashMap<String, PaprAccess>,
}

impl Default for AppPermissionSettings {
    fn default() -> Self {
        Self {
            default_local: PaprLocalAccess::None,
            default_network: false,
            app_overrides: HashMap::new(),
        }
    }
}

impl<'de> serde::Deserialize<'de> for AppPermissionSettings {
    /// 兼容旧版持久化格式（defaultLevel/allowLevel3/appOverrides: u8）。
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        use serde::de::Error;

        #[derive(serde::Deserialize)]
        #[serde(untagged)]
        enum Rule {
            Access(PaprAccess),
            Level(u8),
        }

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Settings {
            default_local: Option<PaprLocalAccess>,
            default_network: Option<bool>,
            default_level: Option<u8>,
            #[serde(default)]
            app_overrides: HashMap<String, Rule>,
        }

        let legacy = |level: u8| {
            if level > 3 {
                return Err(D::Error::custom("invalid Papr permission level"));
            }
            Ok(legacy_level_to_access(level))
        };
        let settings = Settings::deserialize(deserializer)?;
        let default = match (
            settings.default_local,
            settings.default_network,
            settings.default_level,
        ) {
            (Some(local), Some(network), _) => PaprAccess { local, network },
            (None, None, Some(level)) => legacy(level)?,
            _ => return Err(D::Error::custom("invalid Papr default permissions")),
        };
        let mut overrides = HashMap::new();
        for (key, rule) in settings.app_overrides {
            let access = match rule {
                Rule::Access(access) => access,
                Rule::Level(level) => legacy(level)?,
            };
            overrides.insert(key, access);
        }
        Ok(Self {
            default_local: default.local,
            default_network: default.network,
            app_overrides: overrides,
        })
    }
}

pub fn get_app_settings() -> Result<AppPermissionSettings, String> {
    Ok(APP_SETTINGS.read()?.1)
}

pub fn set_app_settings(edit: PermissionEdit) -> Result<Option<AppPermissionSettings>, String> {
    APP_SETTINGS.update(&edit)
}

/// manifest 声明的两轴访问；缺省回落到用户全局默认。
fn manifest_access(manifest: &PaprManifest, settings: &AppPermissionSettings) -> PaprAccess {
    if let Some(local) = manifest.local {
        return PaprAccess {
            local,
            network: manifest.network.unwrap_or(false),
        };
    }
    if let Some(level) = manifest.level {
        return legacy_level_to_access(level);
    }
    PaprAccess {
        local: settings.default_local,
        network: settings.default_network,
    }
}

/// C-2：逐 app 覆盖按「所在工作区」命名空间化：`<scope>::<appId>`。
/// scope 为归一化后的工作区路径（无工作区 / global 挂载 = 空串），与 TS
/// levelGrants.appOverrideKey / projectRecordScope.normalizeWorkspaceId 对齐。
/// 否则项目 A/B 的同名 app 会互相收窄/放大权限。
pub fn override_key(scope: &str, app_id: &str) -> String {
    format!("{scope}::{app_id}")
}

fn normalize_scope(path: &str) -> String {
    path.trim().trim_end_matches(['/', '\\']).to_string()
}

/// app 当前挂载所在工作区（app_context 注册表）；未注册 → 空 scope。
fn scope_for_app(app_id: &str) -> String {
    crate::papr_runtime::app_context::get(app_id)
        .map(|ctx| normalize_scope(&ctx.workspace_path))
        .unwrap_or_default()
}

impl PermissionStore {
    fn effective_access(
        &self,
        manifest: &PaprManifest,
        app_id: &str,
        scoped_key: &str,
    ) -> Result<PaprAccess, String> {
        for _ in 0..3 {
            let (raw, mut settings) = self.read()?;
            let declared = manifest_access(manifest, &settings);
            if let Some(&access) = settings.app_overrides.get(scoped_key) {
                return Ok(intersect_access(access, declared));
            }
            let Some(legacy) = settings.app_overrides.remove(app_id) else {
                return Ok(declared);
            };
            settings.app_overrides.insert(scoped_key.to_owned(), legacy);
            if self.commit(raw.as_deref(), &settings)? {
                return Ok(intersect_access(legacy, declared));
            }
            // An edit landed between read and migration. Re-evaluate the new
            // permissions instead of restoring the previous user's limits.
        }
        Err("应用权限已更改，请重试".into())
    }
}

fn try_effective_access(manifest: &PaprManifest, app_id: &str) -> Result<PaprAccess, String> {
    let key = override_key(&scope_for_app(app_id), app_id);
    APP_SETTINGS.effective_access(manifest, app_id, &key)
}

/// CSP 生成不能返回错误，设置不可用时按最低权限处理。
pub fn resolve_effective_access(manifest: &PaprManifest, app_id: &str) -> PaprAccess {
    try_effective_access(manifest, app_id).unwrap_or(PaprAccess::NONE)
}

fn manifest_declares_agent(manifest: &PaprManifest, agent_name: &str) -> bool {
    manifest
        .agents
        .as_ref()
        .map(|agents| agents.iter().any(|a| a.name == agent_name))
        .unwrap_or(false)
}

/// papr SDK 能力检查（两轴模型）：
/// - storage/fs 是 app 自有沙箱，永远放行（路径仍限制在 app data 目录）；
///   local 轴只约束项目工作区（agent read/write/bash），与 JS 层 accessAllows 对齐；
/// - http 需要网络轴开启；
/// - agent:run:<name> 需要 manifest 声明了该 agent（工具集由 worker 按轴过滤）。
pub fn check_permission(
    manifest: &PaprManifest,
    app_id: &str,
    capability: &str,
) -> Result<(), String> {
    if capability.starts_with("http:") {
        let access = try_effective_access(manifest, app_id)?;
        if access.network {
            return Ok(());
        }
        return Err(format!(
            "permission denied: '{}' requires network access (app '{}' network is off)",
            capability, app_id
        ));
    }
    if capability.starts_with("agent:run:") {
        let agent_name = capability.strip_prefix("agent:run:").unwrap_or("");
        if manifest_declares_agent(manifest, agent_name) {
            return Ok(());
        }
        return Err(format!(
            "permission denied: agent '{}' not declared in manifest (app '{}')",
            agent_name, app_id
        ));
    }
    if capability.starts_with("storage:") || capability.starts_with("fs:") {
        return Ok(());
    }

    Err(format!(
        "unknown capability '{}' for app '{}'",
        capability, app_id
    ))
}

#[cfg(test)]
mod tests;
