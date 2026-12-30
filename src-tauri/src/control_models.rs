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
    #[serde(default)]
    pub entry_id: Option<String>,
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

/// Terminal result of `externalModelSwitch` (spec §10.4 / §12.4): all three
/// outcomes (`switched` / `hard-stopped` / `failed`) are final; `detail`
/// carries the honest cost string (e.g. the lossy Codex hard-stop note) and
/// is passed through verbatim — the UI renders it, never a generic "done".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchOutcome {
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Input for `addDefinition` (spec §9.2 / §9.2b). Tagged on the wire with
/// `kind` so the Svelte UI can send any of the three supported shapes as a
/// plain object; unset optionals are omitted so the bridge sees exactly the
/// documented shape instead of explicit nulls.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AddDefinitionInput {
    #[serde(rename = "provider-tool")]
    ProviderTool {
        slug: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        claude_config_dir: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        codex: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        permission_mode: Option<String>,
        tool_name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<DefinitionModel>,
    },
    #[serde(rename = "preset-tool")]
    PresetTool {
        slug: String,
        agent_preset: String,
        tool_name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        model_selection: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        agent_options: Option<DefinitionModel>,
    },
    #[serde(rename = "preset-create-tool")]
    PresetCreateTool {
        slug: String,
        display_name: String,
        description: String,
        persona: Persona,
        #[serde(skip_serializing_if = "Option::is_none")]
        skill_dirs: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        model_selection: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        agent_options: Option<DefinitionModel>,
    },
}

/// Persona source for `preset-create-tool`: inline text (written to the
/// generated bundle's `SOUL.md`) or an existing external file — exactly one
/// of the two on the wire (spec §9.2b).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum Persona {
    Text { text: String },
    SoulPath { soul_path: String },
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

    #[test]
    fn deserializes_provider_tool_input_with_camel_case_fields() {
        let value = json!({
            "kind": "provider-tool",
            "slug": "researcher",
            "claudeConfigDir": "~/.claude",
            "codex": true,
            "permissionMode": "acceptEdits",
            "toolName": "subagent_researcher",
            "model": {"provider": "anthropic", "model": "claude-sonnet-4"}
        });
        let input: AddDefinitionInput = serde_json::from_value(value).unwrap();
        let AddDefinitionInput::ProviderTool {
            slug,
            claude_config_dir,
            codex,
            permission_mode,
            tool_name,
            model,
        } = input
        else {
            panic!("expected ProviderTool variant");
        };
        assert_eq!(slug, "researcher");
        assert_eq!(claude_config_dir.as_deref(), Some("~/.claude"));
        assert_eq!(codex, Some(true));
        assert_eq!(permission_mode.as_deref(), Some("acceptEdits"));
        assert_eq!(tool_name, "subagent_researcher");
        assert_eq!(model.unwrap().provider, "anthropic");
    }

    #[test]
    fn serializes_add_input_with_kind_tag_and_omits_unset_optionals() {
        let input = AddDefinitionInput::PresetTool {
            slug: "reviewer".to_string(),
            agent_preset: "go-engineer".to_string(),
            tool_name: "subagent_reviewer".to_string(),
            model_selection: None,
            agent_options: None,
        };
        let value = serde_json::to_value(&input).unwrap();
        assert_eq!(value["kind"], "preset-tool");
        assert_eq!(value["slug"], "reviewer");
        assert_eq!(value["agentPreset"], "go-engineer");
        assert_eq!(value["toolName"], "subagent_reviewer");
        assert!(value.get("modelSelection").is_none());
        assert!(value.get("agentOptions").is_none());
    }

    #[test]
    fn round_trips_preset_create_tool_with_both_persona_variants() {
        let text_input = AddDefinitionInput::PresetCreateTool {
            slug: "writer".to_string(),
            display_name: "Writer".to_string(),
            description: "Drafts release notes".to_string(),
            persona: Persona::Text {
                text: "You are a writer.".to_string(),
            },
            skill_dirs: Some(vec!["/Users/me/skills".to_string()]),
            tool_name: None,
            model_selection: Some(true),
            agent_options: Some(DefinitionModel {
                provider: "anthropic".to_string(),
                model: "claude-sonnet-4".to_string(),
                reasoning_effort: Some("high".to_string()),
            }),
        };
        let value = serde_json::to_value(&text_input).unwrap();
        assert_eq!(value["kind"], "preset-create-tool");
        assert_eq!(value["displayName"], "Writer");
        assert_eq!(value["description"], "Drafts release notes");
        assert_eq!(value["persona"], json!({"text": "You are a writer."}));
        assert_eq!(value["skillDirs"], json!(["/Users/me/skills"]));
        // tool_name defaults on the bridge side; absent beats sending null.
        assert!(value.get("toolName").is_none());
        assert_eq!(value["modelSelection"], true);
        assert_eq!(value["agentOptions"]["reasoningEffort"], "high");

        let path_input: AddDefinitionInput = serde_json::from_value(json!({
            "kind": "preset-create-tool",
            "slug": "writer",
            "displayName": "Writer",
            "description": "Drafts release notes",
            "persona": {"soulPath": "/Users/me/SOUL.md"}
        }))
        .unwrap();
        let AddDefinitionInput::PresetCreateTool {
            persona,
            skill_dirs,
            tool_name,
            model_selection,
            agent_options,
            ..
        } = path_input
        else {
            panic!("expected PresetCreateTool variant");
        };
        assert_eq!(
            persona,
            Persona::SoulPath {
                soul_path: "/Users/me/SOUL.md".to_string()
            }
        );
        assert_eq!(skill_dirs, None);
        assert_eq!(tool_name, None);
        assert_eq!(model_selection, None);
        assert_eq!(agent_options, None);
    }

    #[test]
    fn rejects_add_input_with_unknown_kind() {
        let result = serde_json::from_value::<AddDefinitionInput>(json!({
            "kind": "nope",
            "slug": "x"
        }));
        assert!(result.is_err());
    }
}
