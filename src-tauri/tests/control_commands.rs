//! Integration tests for the control commands that mutate a DSH-native
//! child's state (`references/spec.md` §12.2): `select_child_model` and
//! `interrupt_child`. Each test runs against a fake bridge listener so the
//! exact `CODE: message` error surface the Svelte UI maps on stays pinned.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixListener;
use std::path::Path;
use std::thread::{self, JoinHandle};

use agent_monitoring_lib::control_client::ControlClient;
use agent_monitoring_lib::{
    add_subagent_definition_impl, interrupt_child_impl, list_external_continuable_impl,
    remove_subagent_definition_impl, select_child_model_impl, set_definition_default_model_impl,
    set_definition_enabled_impl, switch_external_model_impl,
};
use agent_monitoring_lib::control_models::{AddDefinitionInput, DefinitionModel, Persona};
use serde_json::{Value, json};
use tempfile::tempdir;

fn write_token(dir: &Path, token: &str) {
    std::fs::write(dir.join("control-token"), token).unwrap();
}

/// Accept one connection, read one NDJSON request line, and answer with the
/// closure's JSON value. Returns the listener thread handle.
fn fake_listener<F>(dir: &Path, respond: F) -> JoinHandle<()>
where
    F: FnOnce(Value) -> Value + Send + 'static,
{
    let listener = UnixListener::bind(dir.join("control.sock")).unwrap();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let req: Value = serde_json::from_str(&line).unwrap();
        let resp = respond(req);
        let body = format!("{resp}\n");
        let _ = stream.write_all(body.as_bytes());
        let _ = stream.flush();
    })
}

#[test]
fn select_child_model_returns_selection_on_success() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        assert_eq!(req["action"], "selectChildModel");
        assert_eq!(
            req["params"],
            json!({
                "childSessionId": "child-1",
                "provider": "wellflow",
                "model": "claude-haiku-5-5",
                "reasoningEffort": "high"
            })
        );
        json!({
            "id": req["id"],
            "ok": true,
            "result": {"selected": {"provider": "wellflow", "model": "claude-haiku-5-5"}}
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let selection =
        select_child_model_impl(&client, "child-1", "wellflow", "claude-haiku-5-5", Some("high"))
            .unwrap();
    assert_eq!(selection.provider, "wellflow");
    assert_eq!(selection.model, "claude-haiku-5-5");
    assert_eq!(selection.reasoning_effort.as_deref(), None);
    handle.join().unwrap();
}

#[test]
fn select_child_model_error_string_starts_with_bridge_code() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        json!({
            "id": req["id"],
            "ok": false,
            "error": {
                "code": "MODEL_ROUTE_NOT_ALLOWED",
                "message": "This model isn't in the allowed list"
            }
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let err = select_child_model_impl(&client, "child-1", "wellflow", "claude-haiku-5-5", None)
        .unwrap_err();
    assert!(err.starts_with("MODEL_ROUTE_NOT_ALLOWED"));
    assert!(err.contains("This model isn't in the allowed list"));
    handle.join().unwrap();
}

#[test]
fn interrupt_child_succeeds_on_accepted_result() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        assert_eq!(req["action"], "interruptChild");
        assert_eq!(req["params"], json!({"childSessionId": "child-1"}));
        json!({"id": req["id"], "ok": true, "result": {"accepted": true}})
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    interrupt_child_impl(&client, "child-1").unwrap();
    handle.join().unwrap();
}

#[test]
fn interrupt_child_error_string_starts_with_bridge_code() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        json!({
            "id": req["id"],
            "ok": false,
            "error": {"code": "NOT_RESUMABLE", "message": "agent is already interrupted"}
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let err = interrupt_child_impl(&client, "child-1").unwrap_err();
    assert!(err.starts_with("NOT_RESUMABLE"));
    assert!(err.contains("agent is already interrupted"));
    handle.join().unwrap();
}

#[test]
fn control_commands_report_unavailable_without_control_plane() {
    let client = ControlClient::new(std::path::PathBuf::from("/nonexistent"));
    let err = select_child_model_impl(&client, "child-1", "p", "m", None).unwrap_err();
    assert_eq!(err, "control plane unavailable");
    let err = interrupt_child_impl(&client, "child-1").unwrap_err();
    assert_eq!(err, "control plane unavailable");
    let err = add_subagent_definition_impl(&client, sample_provider_tool_input()).unwrap_err();
    assert_eq!(err, "control plane unavailable");
    let err = remove_subagent_definition_impl(&client, "some-bundle").unwrap_err();
    assert_eq!(err, "control plane unavailable");
    let err =
        set_definition_enabled_impl(&client, Some("entry-1"), None, true).unwrap_err();
    assert_eq!(err, "control plane unavailable");
    let err = switch_external_model_impl(&client, "run-1", "claude", "claude-sonnet-4", None)
        .unwrap_err();
    assert_eq!(err, "control plane unavailable");
}

fn sample_provider_tool_input() -> AddDefinitionInput {
    AddDefinitionInput::ProviderTool {
        slug: "researcher".to_string(),
        claude_config_dir: None,
        codex: None,
        permission_mode: None,
        tool_name: "subagent_researcher".to_string(),
        model: None,
    }
}

#[test]
fn add_subagent_definition_sends_provider_tool_wire_shape() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        assert_eq!(req["action"], "addDefinition");
        assert_eq!(
            req["params"],
            json!({
                "kind": "provider-tool",
                "slug": "researcher",
                "claudeConfigDir": "~/.claude",
                "toolName": "subagent_researcher",
                "model": {"provider": "anthropic", "model": "claude-sonnet-4"}
            })
        );
        json!({
            "id": req["id"],
            "ok": true,
            "result": {
                "changed": true,
                "application": "applied",
                "stage": "install",
                "target": "@agent-monitor-generated/researcher"
            }
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let result = add_subagent_definition_impl(
        &client,
        AddDefinitionInput::ProviderTool {
            slug: "researcher".to_string(),
            claude_config_dir: Some("~/.claude".to_string()),
            codex: None,
            permission_mode: None,
            tool_name: "subagent_researcher".to_string(),
            model: Some(DefinitionModel {
                provider: "anthropic".to_string(),
                model: "claude-sonnet-4".to_string(),
                reasoning_effort: None,
            }),
        },
    )
    .unwrap();
    assert!(result.changed);
    assert_eq!(result.application, "applied");
    assert_eq!(result.stage, "install");
    handle.join().unwrap();
}

#[test]
fn add_subagent_definition_sends_preset_create_tool_wire_shape() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        assert_eq!(req["action"], "addDefinition");
        assert_eq!(
            req["params"],
            json!({
                "kind": "preset-create-tool",
                "slug": "writer",
                "displayName": "Writer",
                "description": "Drafts release notes",
                "persona": {"text": "You are a writer."},
                "skillDirs": ["/Users/me/skills"],
                "toolName": "subagent_writer",
                "modelSelection": true,
                "agentOptions": {
                    "provider": "anthropic",
                    "model": "claude-sonnet-4",
                    "reasoningEffort": "high"
                }
            })
        );
        json!({
            "id": req["id"],
            "ok": true,
            "result": {
                "changed": true,
                "application": "restart-required",
                "restartReason": "no-hmr",
                "stage": "install",
                "target": "@agent-monitor-generated/writer"
            }
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let result = add_subagent_definition_impl(
        &client,
        AddDefinitionInput::PresetCreateTool {
            slug: "writer".to_string(),
            display_name: "Writer".to_string(),
            description: "Drafts release notes".to_string(),
            persona: Persona::Text {
                text: "You are a writer.".to_string(),
            },
            skill_dirs: Some(vec!["/Users/me/skills".to_string()]),
            tool_name: Some("subagent_writer".to_string()),
            model_selection: Some(true),
            agent_options: Some(DefinitionModel {
                provider: "anthropic".to_string(),
                model: "claude-sonnet-4".to_string(),
                reasoning_effort: Some("high".to_string()),
            }),
        },
    )
    .unwrap();
    assert_eq!(result.application, "restart-required");
    assert_eq!(result.restart_reason.as_deref(), Some("no-hmr"));
    handle.join().unwrap();
}

#[test]
fn add_subagent_definition_surfaces_rejected_error_as_string() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |_req| {
        json!({
            "id": "_",
            "ok": false,
            "error": {"code": "INVALID_SLUG", "message": "bad slug"}
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let result = add_subagent_definition_impl(&client, sample_provider_tool_input());
    assert!(result.is_err());
    assert!(result.unwrap_err().contains("INVALID_SLUG"));
    handle.join().unwrap();
}

#[test]
fn add_subagent_definition_reports_invalid_response_shape() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        // Missing `stage`/`target`: a deserialize failure must surface as an
        // error string, never a panic in the command.
        json!({"id": req["id"], "ok": true, "result": {"changed": true}})
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let err = add_subagent_definition_impl(&client, sample_provider_tool_input()).unwrap_err();
    assert!(err.starts_with("invalid addDefinition response:"));
    handle.join().unwrap();
}

#[test]
fn remove_subagent_definition_sends_bundle_name_and_returns_change_result() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        assert_eq!(req["action"], "removeDefinition");
        assert_eq!(
            req["params"],
            json!({"bundleName": "@agent-monitor-generated/researcher"})
        );
        json!({
            "id": req["id"],
            "ok": true,
            "result": {
                "changed": true,
                "application": "applied",
                "stage": "remove",
                "target": "@agent-monitor-generated/researcher"
            }
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let result =
        remove_subagent_definition_impl(&client, "@agent-monitor-generated/researcher").unwrap();
    assert!(result.changed);
    assert_eq!(result.stage, "remove");
    handle.join().unwrap();
}

#[test]
fn remove_subagent_definition_error_string_starts_with_bridge_code() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |_req| {
        json!({
            "id": "_",
            "ok": false,
            "error": {
                "code": "NOT_REMOVABLE",
                "message": "Bundle is not app-generated and cannot be removed: x"
            }
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let err = remove_subagent_definition_impl(&client, "x").unwrap_err();
    assert!(err.starts_with("NOT_REMOVABLE"));
    handle.join().unwrap();
}

#[test]
fn set_definition_enabled_sends_entry_id_when_present() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        assert_eq!(req["action"], "setDefinitionEnabled");
        // entryId wins; bundleName must be absent, not null.
        assert_eq!(
            req["params"],
            json!({"entryId": "tool-subagent-claude", "enabled": true})
        );
        json!({
            "id": req["id"],
            "ok": true,
            "result": {
                "changed": true,
                "application": "applied",
                "stage": "toggle",
                "target": "tool-subagent-claude"
            }
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let result = set_definition_enabled_impl(&client, Some("tool-subagent-claude"), None, true)
        .unwrap();
    assert!(result.changed);
    handle.join().unwrap();
}

#[test]
fn set_definition_enabled_falls_back_to_bundle_name() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        assert_eq!(
            req["params"],
            json!({"bundleName": "@agent-monitor-generated/writer", "enabled": false})
        );
        json!({
            "id": req["id"],
            "ok": true,
            "result": {
                "changed": true,
                "application": "applied",
                "stage": "toggle",
                "target": "@agent-monitor-generated/writer"
            }
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    set_definition_enabled_impl(
        &client,
        None,
        Some("@agent-monitor-generated/writer"),
        false,
    )
    .unwrap();
    handle.join().unwrap();
}

#[test]
fn set_definition_enabled_surfaces_bridge_validation_error() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |_req| {
        json!({
            "id": "_",
            "ok": false,
            "error": {"code": "INVALID_INPUT", "message": "entryId or bundleName is required"}
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    // Both targets None is legal at the Rust boundary; the bridge owns the
    // validation and its error surfaces as `INVALID_INPUT: ...`.
    let err = set_definition_enabled_impl(&client, None, None, true).unwrap_err();
    assert!(err.starts_with("INVALID_INPUT"));
    handle.join().unwrap();
}

#[test]
fn set_definition_default_model_returns_change_result_on_success() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        assert_eq!(req["action"], "setDefinitionDefaultModel");
        assert_eq!(
            req["params"],
            json!({
                "targetId": "tool-subagent-claude",
                "provider": "wellflow",
                "model": "claude-haiku-5-5",
                "reasoningEffort": "high"
            })
        );
        json!({
            "id": req["id"],
            "ok": true,
            "result": {
                "changed": true,
                "application": "applied",
                "stage": "install",
                "target": "@agent-monitor-generated/override-tool-subagent-claude"
            }
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let result = set_definition_default_model_impl(
        &client,
        "tool-subagent-claude",
        "wellflow",
        "claude-haiku-5-5",
        Some("high"),
    )
    .unwrap();
    assert!(result.changed);
    assert_eq!(result.application, "applied");
    assert_eq!(result.stage, "install");
    assert_eq!(
        result.target,
        "@agent-monitor-generated/override-tool-subagent-claude"
    );
    assert_eq!(result.restart_reason, None);
    handle.join().unwrap();
}

#[test]
fn set_definition_default_model_passes_optional_fields_and_restart_reason_through() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        // No reasoningEffort: the field must be absent from params, not null,
        // so the bridge's own validation sees exactly the documented shape.
        assert_eq!(req["params"].get("reasoningEffort"), None);
        json!({
            "id": req["id"],
            "ok": true,
            "result": {
                "changed": true,
                "application": "restart-required",
                "restartReason": "no-hmr",
                "stage": "rewrite",
                "target": "/state/generated-bundles/app.patch.yml"
            }
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let result = set_definition_default_model_impl(
        &client,
        "tool-subagent-claude",
        "wellflow",
        "claude-haiku-5-5",
        None,
    )
    .unwrap();
    assert_eq!(result.application, "restart-required");
    assert_eq!(result.restart_reason.as_deref(), Some("no-hmr"));
    handle.join().unwrap();
}

#[test]
fn set_definition_default_model_error_string_starts_with_bridge_code() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        json!({
            "id": req["id"],
            "ok": false,
            "error": {"code": "TARGET_NOT_FOUND", "message": "No definition row with id: nope"}
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let err = set_definition_default_model_impl(&client, "nope", "p", "m", None).unwrap_err();
    assert!(err.starts_with("TARGET_NOT_FOUND"));
    assert!(err.contains("No definition row with id: nope"));
    handle.join().unwrap();
}

#[test]
fn switch_external_model_sends_camel_case_params_and_returns_outcome() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        assert_eq!(req["action"], "externalModelSwitch");
        assert_eq!(
            req["params"],
            json!({
                "runId": "claude-run-7",
                "provider": "claude",
                "model": "claude-sonnet-4",
                "graceMs": 4000
            })
        );
        json!({
            "id": req["id"],
            "ok": true,
            "result": {"outcome": "switched", "detail": null}
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let outcome =
        switch_external_model_impl(&client, "claude-run-7", "claude", "claude-sonnet-4", Some(4000))
            .unwrap();
    assert_eq!(outcome.outcome, "switched");
    assert_eq!(outcome.detail, None);
    handle.join().unwrap();
}

#[test]
fn switch_external_model_omits_grace_ms_when_unset() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        // graceMs absent, not null: the bridge applies its own default grace
        // to exactly the documented shape.
        assert_eq!(req["params"].get("graceMs"), None);
        json!({
            "id": req["id"],
            "ok": true,
            "result": {"outcome": "switched"}
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let outcome =
        switch_external_model_impl(&client, "codex-run-3", "codex", "gpt-5.2-codex", None).unwrap();
    assert_eq!(outcome.outcome, "switched");
    assert_eq!(outcome.detail, None);
    handle.join().unwrap();
}

#[test]
fn switch_external_model_passes_hard_stopped_detail_through() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |_req| {
        json!({
            "id": "_",
            "ok": true,
            "result": {
                "outcome": "hard-stopped",
                "detail": "turn aborted before boundary; in-flight tool effects may be incomplete"
            }
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let outcome =
        switch_external_model_impl(&client, "codex-run-3", "codex", "gpt-5.2-codex", Some(2000))
            .unwrap();
    assert_eq!(outcome.outcome, "hard-stopped");
    assert_eq!(
        outcome.detail.as_deref(),
        Some("turn aborted before boundary; in-flight tool effects may be incomplete")
    );
    handle.join().unwrap();
}

#[test]
fn switch_external_model_failed_outcome_is_a_result_not_an_error() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |_req| {
        // Spec §10.4 step 5: a provider/session failure finalizes the run as a
        // normal error result and reports `failed` — a terminal structured
        // outcome, not an exception-style bridge error.
        json!({
            "id": "_",
            "ok": true,
            "result": {"outcome": "failed", "detail": "stream closed before the boundary"}
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let outcome = switch_external_model_impl(&client, "run-x", "claude", "m", None).unwrap();
    assert_eq!(outcome.outcome, "failed");
    assert_eq!(outcome.detail.as_deref(), Some("stream closed before the boundary"));
    handle.join().unwrap();
}

#[test]
fn switch_external_model_error_string_starts_with_bridge_code() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        json!({
            "id": req["id"],
            "ok": false,
            "error": {"code": "TARGET_NOT_FOUND", "message": "no continuable run: run-404"}
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let err =
        switch_external_model_impl(&client, "run-404", "claude", "claude-sonnet-4", None)
            .unwrap_err();
    assert!(err.starts_with("TARGET_NOT_FOUND"));
    assert!(err.contains("no continuable run: run-404"));
    handle.join().unwrap();
}


#[test]
fn list_external_continuable_calls_bridge_action_and_returns_run_ids() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        assert_eq!(req["action"], "listExternalContinuable");
        assert_eq!(req["params"], json!({}));
        json!({"id": req["id"], "ok": true, "result": ["run-claude-1", "run-codex-2"]})
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let runs = list_external_continuable_impl(&client).unwrap();
    assert_eq!(runs, vec!["run-claude-1", "run-codex-2"]);
    handle.join().unwrap();
}

#[test]
fn list_external_continuable_error_string_starts_with_bridge_code() {
    let dir = tempdir().unwrap();
    write_token(dir.path(), "deadbeef");
    let handle = fake_listener(dir.path(), |req| {
        json!({
            "id": req["id"],
            "ok": false,
            "error": {"code": "UNAUTHORIZED", "message": "bad token"}
        })
    });
    let client = ControlClient::new(dir.path().to_path_buf());
    let err = list_external_continuable_impl(&client).unwrap_err();
    assert!(err.starts_with("UNAUTHORIZED"));
    handle.join().unwrap();
}
