//! Serde data models shared across the backend.
//!
//! Two families of types live here:
//! - "Bridge" types mirror the JSON written by the DSH Host plugin
//!   (`docs/CONTRACT.md` §1). They tolerate missing/extra fields so a bridge
//!   file from a newer/older plugin version never breaks parsing.
//! - "Snapshot" types mirror the Tauri IPC contract consumed by the Svelte UI
//!   (`docs/CONTRACT.md` §4).

use serde::{Deserialize, Serialize};

/// Lanes hidden by default in a fresh profile (the user can unhide them from
/// Settings → Hidden lanes).
pub const DEFAULT_HIDDEN_LANES: &[&str] = &["fork", "subagent"];

// ---------------------------------------------------------------------
// Settings (CONTRACT.md §3)
// ---------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub schema_version: u32,
    pub error_window_ms: u64,
    pub refresh_interval_ms: u64,
    pub dsh_state_path: String,
    pub hidden_lanes: Vec<String>,
    pub theme: String,
    pub include_external: bool,
    pub wizard_completed: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            schema_version: 2,
            error_window_ms: 300_000,
            refresh_interval_ms: 1_500,
            dsh_state_path: "~/.dsh/agent-monitor/bridge-state.json".to_string(),
            hidden_lanes: DEFAULT_HIDDEN_LANES.iter().map(|s| s.to_string()).collect(),
            theme: "system".to_string(),
            include_external: true,
            wizard_completed: false,
        }
    }
}

// ---------------------------------------------------------------------
// Bridge state file (CONTRACT.md §1)
// ---------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeModel {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeError {
    pub message: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeSession {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub agent_preset: Option<String>,
    #[serde(default)]
    pub model: Option<BridgeModel>,
    /// "running" | "idle"
    #[serde(default = "default_idle_status")]
    pub status: String,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub elapsed_ms: Option<i64>,
    #[serde(default)]
    pub last_activity_at: Option<i64>,
    #[serde(default)]
    pub last_error: Option<BridgeError>,
}

fn default_idle_status() -> String {
    "idle".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeLead {
    #[serde(default = "default_lead_id")]
    pub id: String,
    #[serde(default = "default_lead_name")]
    pub name: String,
    #[serde(default)]
    pub active_sessions: i64,
    #[serde(default)]
    pub sessions: Vec<BridgeSession>,
    #[serde(default)]
    pub last_error: Option<BridgeError>,
}

fn default_lead_id() -> String {
    "lead".to_string()
}

fn default_lead_name() -> String {
    "DSH Lead".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeRun {
    pub run_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub parent_session_id: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub tool: Option<String>,
    #[serde(default)]
    pub task_title: Option<String>,
    #[serde(default)]
    pub model: Option<BridgeModel>,
    #[serde(default)]
    pub local: bool,
    pub started_at: i64,
    #[serde(default)]
    pub ended_at: Option<i64>,
    #[serde(default)]
    pub elapsed_ms: Option<i64>,
    #[serde(default)]
    pub outcome: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeLane {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    /// "claude" | "codex" | "specialist" | "fork" | "generic"
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub tool: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub running: i64,
    #[serde(default)]
    pub active_runs: Vec<BridgeRun>,
    #[serde(default)]
    pub last_started_at: Option<i64>,
    #[serde(default)]
    pub last_ended_at: Option<i64>,
    #[serde(default)]
    pub last_outcome: Option<String>,
    #[serde(default)]
    pub last_error: Option<BridgeError>,
    #[serde(default)]
    pub recent_runs: Vec<BridgeRun>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BridgeSummary {
    #[serde(default)]
    pub active: i64,
    #[serde(default)]
    pub idle: i64,
    #[serde(default)]
    pub error: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeState {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub instance_id: Option<String>,
    #[serde(default)]
    pub dsh_version: Option<String>,
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default)]
    pub started_at: Option<i64>,
    pub heartbeat_at: i64,
    #[serde(default)]
    pub lead: Option<BridgeLead>,
    #[serde(default)]
    pub lanes: Vec<BridgeLane>,
    #[serde(default)]
    pub summary: Option<BridgeSummary>,
}

fn default_schema_version() -> u32 {
    1
}

// ---------------------------------------------------------------------
// Snapshot / IPC types (CONTRACT.md §4)
// ---------------------------------------------------------------------

pub type Status = String; // "active" | "idle" | "error" | "offline"
pub type Kind = String; // "lead" | "claude" | "codex" | "specialist" | "fork" | "generic"

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

impl From<BridgeModel> for Model {
    fn from(m: BridgeModel) -> Self {
        Model {
            provider: m.provider,
            model: m.model,
            reasoning_effort: m.reasoning_effort,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorInfo {
    pub message: String,
    pub at: i64,
}

impl From<BridgeError> for ErrorInfo {
    fn from(e: BridgeError) -> Self {
        ErrorInfo {
            message: e.message,
            at: e.at,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub run_id: String,
    pub session_id: String,
    pub parent_session_id: String,
    pub provider: String,
    pub tool: Option<String>,
    pub task_title: String,
    pub model: Option<Model>,
    pub local: bool,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub elapsed_ms: Option<i64>,
    /// "running" | "completed" | "error" | "refusal" | "aborted" | "max-tokens" | null
    pub outcome: Option<String>,
    pub error: Option<String>,
    pub source: String, // "dsh-bridge"
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalProcess {
    pub pid: i64,
    pub ppid: Option<i64>,
    /// "claude" | "codex"
    pub kind: String,
    pub profile: Option<String>,
    pub started_at: i64,
    pub elapsed_ms: i64,
    pub command: String,
    /// Active model resolved from the CLI config / settings for this process'
    /// profile (best effort; None when it cannot be resolved).
    #[serde(default)]
    pub model: Option<Model>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSession {
    pub id: String,
    /// "claude" | "codex"
    pub provider: String,
    pub profile: Option<String>,
    pub path: String,
    pub model: Option<Model>,
    pub task_title: Option<String>,
    pub started_at: Option<i64>,
    pub last_activity_at: i64,
    pub elapsed_ms: Option<i64>,
    pub active: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeadSession {
    pub id: String,
    pub title: Option<String>,
    pub cwd: Option<String>,
    pub agent_preset: Option<String>,
    pub model: Option<Model>,
    /// "running" | "idle"
    pub status: String,
    pub started_at: Option<i64>,
    pub elapsed_ms: Option<i64>,
    pub last_activity_at: i64,
    pub last_error: Option<ErrorInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub id: String,
    pub name: String,
    pub kind: Kind,
    pub tool: Option<String>,
    pub provider: Option<String>,
    pub status: Status,
    pub active_count: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sessions: Option<Vec<LeadSession>>,
    pub active_runs: Vec<Run>,
    pub active_processes: Vec<ExternalProcess>,
    pub recent_runs: Vec<Run>,
    pub recent_external_sessions: Vec<ExternalSession>,
    pub last_started_at: Option<i64>,
    pub last_ended_at: Option<i64>,
    pub last_outcome: Option<String>,
    pub last_error: Option<ErrorInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveItem {
    pub id: String,
    pub node_id: String,
    pub node_name: String,
    /// "lead" | "run" | "process"
    pub kind: String,
    pub title: String,
    pub model: Option<Model>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub started_at: i64,
    pub elapsed_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DshInfo {
    pub online: bool,
    pub heartbeat_age_ms: Option<i64>,
    pub version: Option<String>,
    pub pid: Option<i64>,
    pub state_path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub active: i64,
    pub idle: i64,
    pub error: i64,
    pub offline: i64,
    pub total: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub generated_at: i64,
    pub dsh: DshInfo,
    pub error_window_ms: u64,
    pub summary: Summary,
    pub nodes: Vec<Node>,
    pub active_items: Vec<ActiveItem>,
}

// ---------------------------------------------------------------------
// WizardState (CONTRACT.md §4)
// ---------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WizardState {
    pub dsh_process_running: bool,
    pub dsh_pid: Option<i64>,
    pub bridge_state_file: String,
    pub bridge_file_exists: bool,
    pub bridge_online: bool,
    pub heartbeat_age_ms: Option<i64>,
    pub dsh_version: Option<String>,
    pub lanes_visible: i64,
    pub has_completed_wizard: bool,
}

// ---------------------------------------------------------------------
// Collector output (internal, produced by collector.rs, consumed by aggregator.rs)
// ---------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Default)]
pub struct CollectorOutput {
    pub processes: Vec<ExternalProcess>,
    pub sessions: Vec<ExternalSession>,
    /// Resolved default model per external lane (`claude-<profile>`, `claude`
    /// for the default profile, `codex`), used to fill missing model fields on
    /// active runs/processes.
    pub lane_models: Vec<LaneModel>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaneModel {
    pub lane_id: String,
    pub model: Model,
}

impl CollectorOutput {
    /// Lane id for an external process/session, e.g. `claude-work` or `codex`.
    pub fn lane_id_for_process(p: &ExternalProcess) -> String {
        match p.kind.as_str() {
            "codex" => "codex".to_string(),
            _ => match &p.profile {
                Some(profile) => format!("claude-{profile}"),
                None => "claude".to_string(),
            },
        }
    }

    pub fn lane_id_for_session(s: &ExternalSession) -> String {
        match s.provider.as_str() {
            "codex" => "codex".to_string(),
            _ => match &s.profile {
                Some(profile) => format!("claude-{profile}"),
                None => "claude".to_string(),
            },
        }
    }
}
