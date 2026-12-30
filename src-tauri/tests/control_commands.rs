//! Integration tests for the control commands that mutate a DSH-native
//! child's state (`references/spec.md` §12.2): `select_child_model` and
//! `interrupt_child`. Each test runs against a fake bridge listener so the
//! exact `CODE: message` error surface the Svelte UI maps on stays pinned.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixListener;
use std::path::Path;
use std::thread::{self, JoinHandle};

use agent_monitoring_lib::control_client::ControlClient;
use agent_monitoring_lib::{interrupt_child_impl, select_child_model_impl};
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
}
