//! Wire types shared with the DSH bridge control channel
//! (`references/spec.md` §9.1) and the Tauri IPC contract.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefinitionModel {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Definition {
    pub id: String,
    pub kind: String,
    pub tool_name: Option<String>,
    pub lane_id: Option<String>,
    pub provider_name: Option<String>,
    pub preset_id: Option<String>,
    pub model: Option<DefinitionModel>,
    pub bundle_name: Option<String>,
    pub owned: String,
    pub enabled: bool,
    pub removable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlStatus {
    pub available: bool,
    pub reason: Option<String>,
}

/// The model selection a DSH-native child actually runs on after
/// `selectChildModel` applies it (`references/spec.md` §12.2). The bridge
/// echoes whatever `ctx.subagents.selectModel` resolved, so the optional
/// reasoning effort is passed through as-is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSelection {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

/// What a definition-mutating action (spec §8.1: `addDefinition`,
/// `removeDefinition`, `setDefinitionEnabled`, `setDefinitionDefaultModel`)
/// reports back. `application` distinguishes an `applied` change from a
/// `restart-required` / `pending-hmr` one; `restartReason` is present only
/// when the change needs a DSH restart to take effect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeResult {
    pub changed: bool,
    pub application: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restart_reason: Option<String>,
    pub stage: String,
    pub target: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn deserializes_definition_row_from_bridge() {
        let value = json!({
            "id": "tool-subagent-claude",
            "kind": "provider-tool",
            "toolName": "subagent_claude",
            "laneId": "claude",
            "providerName": "claude",
            "presetId": null,
            "model": {"provider": "anthropic", "model": "claude-sonnet", "reasoningEffort": "high"},
            "bundleName": "claude-subagent-profiles",
            "owned": "foreign",
            "enabled": true,
            "removable": false
        });
        let definition: Definition = serde_json::from_value(value).unwrap();
        assert_eq!(definition.id, "tool-subagent-claude");
        assert_eq!(definition.tool_name.as_deref(), Some("subagent_claude"));
        assert_eq!(definition.lane_id.as_deref(), Some("claude"));
        assert_eq!(definition.model.as_ref().unwrap().provider, "anthropic");
        assert_eq!(
            definition
                .model
                .as_ref()
                .unwrap()
                .reasoning_effort
                .as_deref(),
            Some("high")
        );
        assert_eq!(definition.bundle_name.as_deref(), Some("claude-subagent-profiles"));
        assert_eq!(definition.owned, "foreign");
        assert!(definition.enabled);
        assert!(!definition.removable);
    }

    #[test]
    fn deserializes_definition_row_with_null_optionals() {
        let value = json!({
            "id": "tool-subagent-codex",
            "kind": "other",
            "toolName": "subagent_codex",
            "laneId": "codex",
            "providerName": null,
            "presetId": null,
            "model": null,
            "bundleName": null,
            "owned": "foreign",
            "enabled": false,
            "removable": false
        });
        let definition: Definition = serde_json::from_value(value).unwrap();
        assert!(definition.model.is_none());
        assert!(definition.bundle_name.is_none());
        assert!(!definition.enabled);
    }
}
