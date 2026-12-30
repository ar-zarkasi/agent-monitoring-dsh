//! Client for the DSH bridge control channel (`references/spec.md` §8).
//!
//! The control plane is optional: a missing socket or token is reported as
//! [`ControlError::Unavailable`] and callers fall back to read-only behaviour.
//! The token is re-read on every call because the bridge rotates it on each
//! `apply()` (DSH restart / plugin reload).

use std::fmt;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{Value, json};

const TOKEN_FILE: &str = "control-token";
const SOCKET_FILE: &str = "control.sock";
/// Defensive cap for a single response line; the bridge caps requests at 1 MiB.
const MAX_RESPONSE_LINE_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlError {
    Unavailable,
    Unauthorized,
    Timeout,
    Rejected { code: String, message: String },
}

impl fmt::Display for ControlError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unavailable => write!(f, "control plane unavailable"),
            Self::Unauthorized => write!(f, "UNAUTHORIZED: control plane rejected the request"),
            Self::Timeout => write!(f, "control plane timed out"),
            Self::Rejected { code, message } => write!(f, "{code}: {message}"),
        }
    }
}

impl std::error::Error for ControlError {}

#[derive(Debug, Clone)]
pub struct ControlClient {
    state_dir: PathBuf,
}

impl ControlClient {
    pub fn new(state_dir: PathBuf) -> Self {
        Self { state_dir }
    }

    /// Send one NDJSON request over a fresh connection and return its `result`.
    ///
    /// Token and socket are resolved on every call so token rotation across a
    /// DSH restart is picked up without reconstructing the client. No retries
    /// happen here; callers decide whether a failed action is safe to retry.
    pub fn call(
        &self,
        action: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, ControlError> {
        let token = self.read_token()?;

        let socket_path = self.state_dir.join(SOCKET_FILE);
        let stream =
            UnixStream::connect(&socket_path).map_err(|_| ControlError::Unavailable)?;
        stream
            .set_read_timeout(Some(timeout))
            .map_err(|_| ControlError::Unavailable)?;
        stream
            .set_write_timeout(Some(timeout))
            .map_err(|_| ControlError::Unavailable)?;

        let request = json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "token": token,
            "action": action,
            "params": params,
        });
        let mut payload =
            serde_json::to_vec(&request).map_err(|_| ControlError::Unavailable)?;
        payload.push(b'\n');

        let mut write_stream = &stream;
        write_stream
            .write_all(&payload)
            .map_err(map_io_error)?;
        write_stream.flush().map_err(map_io_error)?;

        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        let bytes_read = {
            let mut limited = (&mut reader).take(MAX_RESPONSE_LINE_BYTES);
            limited.read_line(&mut line).map_err(map_read_error)?
        };
        if bytes_read == 0 {
            // The request was sent and the bridge closed without answering;
            // the action may or may not have applied (spec §12.3).
            return Err(no_response_error());
        }
        if bytes_read as u64 >= MAX_RESPONSE_LINE_BYTES && !line.ends_with('\n') {
            return Err(no_response_error());
        }

        let response: Value = serde_json::from_str(&line).map_err(|_| no_response_error())?;
        let ok = response
            .get("ok")
            .and_then(Value::as_bool)
            .ok_or_else(no_response_error)?;

        if ok {
            return Ok(response.get("result").cloned().unwrap_or(Value::Null));
        }

        let error = response.get("error");
        let code = error
            .and_then(|e| e.get("code"))
            .and_then(Value::as_str)
            .unwrap_or("UNKNOWN");
        let message = error
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("Unknown error");

        if code == "UNAUTHORIZED" {
            Err(ControlError::Unauthorized)
        } else {
            Err(ControlError::Rejected {
                code: code.to_string(),
                message: message.to_string(),
            })
        }
    }

    fn read_token(&self) -> Result<String, ControlError> {
        let raw = std::fs::read_to_string(self.state_dir.join(TOKEN_FILE))
            .map_err(|_| ControlError::Unavailable)?;
        let token = raw.trim();
        if token.is_empty() {
            return Err(ControlError::Unavailable);
        }
        Ok(token.to_string())
    }
}

fn map_io_error(err: io::Error) -> ControlError {
    match err.kind() {
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => ControlError::Timeout,
        _ => ControlError::Unavailable,
    }
}

fn map_read_error(err: io::Error) -> ControlError {
    match err.kind() {
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => ControlError::Timeout,
        _ => no_response_error(),
    }
}

fn no_response_error() -> ControlError {
    ControlError::Rejected {
        code: "NO_RESPONSE".to_string(),
        message: "no response from control plane; outcome unknown, re-fetch state".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixListener;
    use std::path::{Path, PathBuf};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;
    use tempfile::tempdir;

    fn write_token(dir: &Path, token: &str) {
        std::fs::write(dir.join("control-token"), token).unwrap();
    }

    /// Accept one connection, read one NDJSON request line, and answer with
    /// the closure's JSON value. Returns the listener thread handle.
    fn fake_listener<F>(dir: &Path, respond: F) -> JoinHandle<()>
    where
        F: FnOnce(serde_json::Value) -> serde_json::Value + Send + 'static,
    {
        let listener = UnixListener::bind(dir.join("control.sock")).unwrap();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let req: serde_json::Value = serde_json::from_str(&line).unwrap();
            let resp = respond(req);
            let body = format!("{}\n", resp);
            // The client may already have timed out and closed its end.
            let _ = stream.write_all(body.as_bytes());
            let _ = stream.flush();
        })
    }

    #[test]
    fn call_sends_token_and_parses_ok_result() {
        let dir = tempdir().unwrap();
        write_token(dir.path(), "deadbeef");
        let handle = fake_listener(dir.path(), |req| {
            assert_eq!(req["token"], "deadbeef");
            assert_eq!(req["action"], "ping");
            assert_eq!(req["params"], json!({}));
            let id = req["id"].as_str().unwrap();
            assert_eq!(uuid::Uuid::parse_str(id).unwrap().get_version_num(), 4);
            json!({"id": req["id"], "ok": true, "result": {"pong": true}})
        });
        let client = ControlClient::new(dir.path().to_path_buf());
        let result = client.call("ping", json!({}), Duration::from_secs(2)).unwrap();
        assert_eq!(result["pong"], true);
        handle.join().unwrap();
    }

    #[test]
    fn call_returns_unavailable_when_socket_is_missing() {
        let client = ControlClient::new(PathBuf::from("/nonexistent"));
        assert!(matches!(
            client.call("ping", json!({}), Duration::from_secs(1)),
            Err(ControlError::Unavailable)
        ));
    }

    #[test]
    fn call_returns_unavailable_when_token_file_is_missing() {
        let dir = tempdir().unwrap();
        let _listener = UnixListener::bind(dir.path().join("control.sock")).unwrap();
        let client = ControlClient::new(dir.path().to_path_buf());
        assert!(matches!(
            client.call("ping", json!({}), Duration::from_secs(1)),
            Err(ControlError::Unavailable)
        ));
    }

    #[test]
    fn call_trims_trailing_newline_from_token_file() {
        let dir = tempdir().unwrap();
        write_token(dir.path(), "deadbeef\n");
        let handle = fake_listener(dir.path(), |req| {
            assert_eq!(req["token"], "deadbeef");
            json!({"id": req["id"], "ok": true, "result": {"ok": true}})
        });
        let client = ControlClient::new(dir.path().to_path_buf());
        client
            .call("ping", json!({}), Duration::from_secs(2))
            .unwrap();
        handle.join().unwrap();
    }

    #[test]
    fn call_maps_rejected_error() {
        let dir = tempdir().unwrap();
        write_token(dir.path(), "deadbeef");
        let handle = fake_listener(dir.path(), |req| {
            json!({
                "id": req["id"],
                "ok": false,
                "error": {"code": "UNKNOWN_ACTION", "message": "Unknown action: nope"}
            })
        });
        let client = ControlClient::new(dir.path().to_path_buf());
        let err = client
            .call("nope", json!({}), Duration::from_secs(2))
            .unwrap_err();
        assert_eq!(
            err,
            ControlError::Rejected {
                code: "UNKNOWN_ACTION".to_string(),
                message: "Unknown action: nope".to_string(),
            }
        );
        handle.join().unwrap();
    }

    #[test]
    fn call_maps_unauthorized_error() {
        let dir = tempdir().unwrap();
        write_token(dir.path(), "stale-token");
        let handle = fake_listener(dir.path(), |req| {
            json!({
                "id": req["id"],
                "ok": false,
                "error": {"code": "UNAUTHORIZED", "message": "Invalid or missing control token"}
            })
        });
        let client = ControlClient::new(dir.path().to_path_buf());
        let err = client
            .call("ping", json!({}), Duration::from_secs(2))
            .unwrap_err();
        assert_eq!(err, ControlError::Unauthorized);
        handle.join().unwrap();
    }

    #[test]
    fn call_times_out_when_server_does_not_respond() {
        let dir = tempdir().unwrap();
        write_token(dir.path(), "deadbeef");
        let handle = fake_listener(dir.path(), |req| {
            thread::sleep(Duration::from_millis(400));
            json!({"id": req["id"], "ok": true, "result": {}})
        });
        let client = ControlClient::new(dir.path().to_path_buf());
        let err = client
            .call("ping", json!({}), Duration::from_millis(100))
            .unwrap_err();
        assert_eq!(err, ControlError::Timeout);
        handle.join().unwrap();
    }

    #[test]
    fn call_reports_unknown_outcome_when_server_closes_without_response() {
        let dir = tempdir().unwrap();
        write_token(dir.path(), "deadbeef");
        let listener = UnixListener::bind(dir.path().join("control.sock")).unwrap();
        let handle = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            // Drop the stream without writing a response.
        });
        let client = ControlClient::new(dir.path().to_path_buf());
        let err = client
            .call("ping", json!({}), Duration::from_secs(2))
            .unwrap_err();
        assert_eq!(
            err,
            ControlError::Rejected {
                code: "NO_RESPONSE".to_string(),
                message: "no response from control plane; outcome unknown, re-fetch state"
                    .to_string(),
            }
        );
        assert!(err.to_string().contains("outcome unknown"));
        handle.join().unwrap();
    }

    #[test]
    fn call_re_reads_rotated_token_on_each_call() {
        let dir = tempdir().unwrap();
        write_token(dir.path(), "first-token");
        let listener = UnixListener::bind(dir.path().join("control.sock")).unwrap();
        let handle = thread::spawn(move || {
            for expected in ["first-token", "rotated-token"] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let req: serde_json::Value = serde_json::from_str(&line).unwrap();
                assert_eq!(req["token"], expected);
                let body = format!("{}\n", json!({"id": req["id"], "ok": true, "result": {}}));
                stream.write_all(body.as_bytes()).unwrap();
                stream.flush().unwrap();
            }
        });

        let client = ControlClient::new(dir.path().to_path_buf());
        client
            .call("ping", json!({}), Duration::from_secs(2))
            .unwrap();
        write_token(dir.path(), "rotated-token");
        client
            .call("ping", json!({}), Duration::from_secs(2))
            .unwrap();
        handle.join().unwrap();
    }
}
