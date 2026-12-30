//! Reads the DSH bridge state file (`docs/CONTRACT.md` §1).
//!
//! Never errors out a Tauri command: any missing/invalid/stale file results
//! in `online: false` and a `None` parsed state, which callers treat as "DSH
//! is not reachable" rather than a hard failure.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::models::BridgeState;

/// Bridge is considered online when the heartbeat is this fresh (ms).
pub const FRESHNESS_WINDOW_MS: i64 = 5_000;

/// Result of a single bridge-file read attempt.
pub struct BridgeRead {
    pub state: Option<BridgeState>,
    pub online: bool,
    pub heartbeat_age_ms: Option<i64>,
}

/// Expand a leading `~` (or `~/...`) to the current user's home directory.
/// Paths that don't start with `~` are returned unchanged.
pub fn expand_tilde(path: &str) -> PathBuf {
    expand_tilde_with_home(path, home_dir().as_deref())
}

fn expand_tilde_with_home(path: &str, home: Option<&Path>) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = home {
            return home.join(rest);
        }
    } else if path == "~" {
        if let Some(home) = home {
            return home.to_path_buf();
        }
    }
    PathBuf::from(path)
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Read and parse the bridge state file at `path` (already expanded).
/// Never panics or returns an `Err` to the caller's caller: invalid JSON,
/// missing file, or unreadable permissions all collapse into `online: false`.
pub fn read_bridge_state(path: &Path, now: i64) -> BridgeRead {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(_) => {
            return BridgeRead {
                state: None,
                online: false,
                heartbeat_age_ms: None,
            };
        }
    };

    let state: BridgeState = match serde_json::from_slice(&bytes) {
        Ok(s) => s,
        Err(_) => {
            return BridgeRead {
                state: None,
                online: false,
                heartbeat_age_ms: None,
            };
        }
    };

    let age = now - state.heartbeat_at;
    // Contract: online when `now - heartbeatAt <= 5000ms`. A negative age
    // (heartbeat timestamp slightly ahead of `now`, e.g. clock skew) is
    // still within the window and therefore online.
    let online = age <= FRESHNESS_WINDOW_MS;
    BridgeRead {
        heartbeat_age_ms: Some(age),
        online,
        state: Some(state),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn expand_tilde_expands_home_relative_path() {
        let home = Path::new("/Users/tester");
        let p = expand_tilde_with_home("~/.dsh/agent-monitor/bridge-state.json", Some(home));
        assert_eq!(
            p,
            PathBuf::from("/Users/tester/.dsh/agent-monitor/bridge-state.json")
        );
    }

    #[test]
    fn expand_tilde_leaves_absolute_path_untouched() {
        let p = expand_tilde("/tmp/bridge-state.json");
        assert_eq!(p, PathBuf::from("/tmp/bridge-state.json"));
    }

    #[test]
    fn missing_file_is_offline_without_error() {
        let now = now_ms();
        let result = read_bridge_state(Path::new("/tmp/does-not-exist-agent-monitor.json"), now);
        assert!(!result.online);
        assert!(result.state.is_none());
    }

    #[test]
    fn invalid_json_is_offline_without_error() {
        let mut path = std::env::temp_dir();
        path.push("agent-monitor-bridge-invalid-test.json");
        {
            let mut f = std::fs::File::create(&path).unwrap();
            f.write_all(b"{ not json").unwrap();
        }
        let now = now_ms();
        let result = read_bridge_state(&path, now);
        assert!(!result.online);
        assert!(result.state.is_none());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn fresh_heartbeat_is_online() {
        let now = 1_767_077_123_456;
        let mut path = std::env::temp_dir();
        path.push("agent-monitor-bridge-fresh-test.json");
        let body = format!(
            r#"{{"schemaVersion":1,"heartbeatAt":{},"lanes":[]}}"#,
            now - 1000
        );
        std::fs::write(&path, body).unwrap();
        let result = read_bridge_state(&path, now);
        assert!(result.online);
        assert_eq!(result.heartbeat_age_ms, Some(1000));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn stale_heartbeat_is_offline() {
        let now = 1_767_077_123_456;
        let mut path = std::env::temp_dir();
        path.push("agent-monitor-bridge-stale-test.json");
        let body = format!(
            r#"{{"schemaVersion":1,"heartbeatAt":{},"lanes":[]}}"#,
            now - 10_000
        );
        std::fs::write(&path, body).unwrap();
        let result = read_bridge_state(&path, now);
        assert!(!result.online);
        assert_eq!(result.heartbeat_age_ms, Some(10_000));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn boundary_exactly_5000ms_is_online() {
        let now = 1_767_077_123_456;
        let mut path = std::env::temp_dir();
        path.push("agent-monitor-bridge-boundary-test.json");
        let body = format!(
            r#"{{"schemaVersion":1,"heartbeatAt":{},"lanes":[]}}"#,
            now - FRESHNESS_WINDOW_MS
        );
        std::fs::write(&path, body).unwrap();
        let result = read_bridge_state(&path, now);
        assert!(result.online);
        let _ = std::fs::remove_file(&path);
    }
}
