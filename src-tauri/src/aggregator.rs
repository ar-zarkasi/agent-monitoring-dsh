//! Pure merge/aggregation logic: bridge state + collector output + settings
//! -> `Snapshot`. `docs/CONTRACT.md` §4 "Merge & status rules".
//!
//! `build_snapshot` has no side effects (no IO, no clock reads beyond the
//! supplied `now_ms`), which keeps it straightforward to unit test.

use crate::models::{
    ActiveItem, BridgeLane, BridgeState, CollectorOutput, DshInfo, ErrorInfo, ExternalProcess,
    ExternalSession, LeadSession, Model, Node, Run, Settings, Snapshot, Summary,
};

/// External default Claude profile lane: the transcript-only lane is shown
/// only while a default-profile Claude process is alive or its latest session
/// was active within this window.
const DEFAULT_EXTERNAL_CLAUDE_LANE_ID: &str = "claude";
const DEFAULT_EXTERNAL_CLAUDE_LANE_NAME: &str = "Claude Desktop";
const EXTERNAL_DEFAULT_FRESH_WINDOW_MS: i64 = 30 * 60 * 1000;

/// Generic fallback lanes (id, name, kind), used when the bridge is offline
/// or to fill in these lanes when a live bridge payload omits them. Any other
/// lane is discovered dynamically from the bridge payload or the external
/// collector; configured subagent lanes are never hardcoded here.
const FALLBACK_CATALOG: &[(&str, &str, &str)] = &[
    ("fork", "Fork", "fork"),
    ("subagent", "Subagent", "generic"),
];

fn humanize_lane_id(id: &str) -> String {
    id.split(['-', '_'])
        .map(|part| {
            let mut c = part.chars();
            match c.next() {
                Some(first) => first.to_uppercase().collect::<String>() + c.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Working, mutable representation of a lane while we build it up, before
/// converting to the final `Node`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LaneOrigin {
    /// Lane from the live bridge payload; ordering keeps its payload index.
    Bridge(usize),
    /// Generic fallback lane (fork/subagent); ordering keeps its catalog index.
    Fallback(usize),
    /// Lane created only because an external process/session was observed.
    External,
}

struct LaneBuilder {
    id: String,
    name: String,
    kind: String,
    tool: Option<String>,
    provider: Option<String>,
    active_runs: Vec<Run>,
    recent_runs: Vec<Run>,
    active_processes: Vec<ExternalProcess>,
    recent_external_sessions: Vec<ExternalSession>,
    last_started_at: Option<i64>,
    last_ended_at: Option<i64>,
    last_outcome: Option<String>,
    last_error: Option<ErrorInfo>,
    /// True when this lane is known to DSH (bridge catalog or default
    /// catalog); false for lanes that only exist because an external
    /// process/session was observed for them.
    dsh_owned: bool,
    origin: LaneOrigin,
}

pub fn build_snapshot(
    now_ms: i64,
    bridge: Option<&BridgeState>,
    bridge_online: bool,
    output: &CollectorOutput,
    settings: &Settings,
) -> Snapshot {
    let mut lanes: Vec<LaneBuilder> = Vec::new();

    if bridge_online {
        if let Some(state) = bridge {
            for (index, bl) in state.lanes.iter().enumerate() {
                lanes.push(lane_from_bridge(bl, index));
            }
        }
    }

    // Ensure the generic fallback lanes exist (marked DSH-owned) without
    // duplicating lanes already present from the bridge.
    for (index, (id, name, kind)) in FALLBACK_CATALOG.iter().enumerate() {
        if !lanes.iter().any(|l| l.id == *id) {
            lanes.push(LaneBuilder {
                id: id.to_string(),
                name: name.to_string(),
                kind: kind.to_string(),
                tool: None,
                provider: None,
                active_runs: Vec::new(),
                recent_runs: Vec::new(),
                active_processes: Vec::new(),
                recent_external_sessions: Vec::new(),
                last_started_at: None,
                last_ended_at: None,
                last_outcome: None,
                last_error: None,
                dsh_owned: true,
                origin: LaneOrigin::Fallback(index),
            });
        }
    }

    // Attach external processes/sessions by lane id, creating missing
    // external lanes as needed, unless includeExternal is false.
    if settings.include_external {
        let live_default_claude = output
            .processes
            .iter()
            .any(|p| p.kind == "claude" && p.profile.is_none());
        for process in &output.processes {
            let lane_id = CollectorOutput::lane_id_for_process(process);
            let lane = find_or_create_external_lane(&mut lanes, &lane_id, &process.kind, process.profile.as_deref());
            lane.active_processes.push(process.clone());
        }
        for session in &output.sessions {
            let lane_id = CollectorOutput::lane_id_for_session(session);
            // The default Claude profile lane is transcript-only when no
            // process is alive: hide it unless the latest activity is fresh.
            if lane_id == DEFAULT_EXTERNAL_CLAUDE_LANE_ID
                && !live_default_claude
                && now_ms - session.last_activity_at > EXTERNAL_DEFAULT_FRESH_WINDOW_MS
            {
                continue;
            }
            let lane = find_or_create_external_lane(&mut lanes, &lane_id, &session.provider, session.profile.as_deref());
            lane.recent_external_sessions.push(session.clone());
        }
    }

    // Sort recentExternalSessions newest-first and cap at 5 per lane.
    for lane in &mut lanes {
        lane.recent_external_sessions
            .sort_by(|a, b| b.last_activity_at.cmp(&a.last_activity_at));
        lane.recent_external_sessions.truncate(5);
    }

    // Fill missing active-model info for Claude/Codex lanes from the
    // collector's resolved CLI configuration models (e.g. Claude Code's
    // settings.json model or Codex's config/default model).
    for lane in &mut lanes {
        let resolved: Option<Model> = output
            .lane_models
            .iter()
            .find(|lm| lm.lane_id == lane.id)
            .or_else(|| {
                if lane.id == "claude" || lane.id.starts_with("claude-") {
                    output.lane_models.iter().find(|lm| lm.lane_id == "claude")
                } else {
                    None
                }
            })
            .map(|lm| lm.model.clone());
        // A run's live process carries the project-resolved model for its cwd;
        // prefer the modeled process whose start is closest to the run's start,
        // then fall back to the lane's profile/global model.
        for run in &mut lane.active_runs {
            if run.model.is_some() {
                continue;
            }
            let from_process = lane
                .active_processes
                .iter()
                .filter_map(|process| {
                    let model = process.model.as_ref()?;
                    Some((process.started_at.abs_diff(run.started_at), model))
                })
                .min_by_key(|(distance, _)| *distance)
                .map(|(_, model)| model.clone());
            run.model = from_process.or_else(|| resolved.clone());
        }
        if let Some(model) = &resolved {
            for process in &mut lane.active_processes {
                if process.model.is_none() {
                    process.model = Some(model.clone());
                }
            }
        }
    }

    // Order: bridge payload order, then generic fallback lanes, then
    // dynamically created external lanes alphabetically.
    sort_lanes(&mut lanes);

    // Build lead node.
    let (lead_node, lead_active_items) = build_lead_node(now_ms, bridge, bridge_online, settings);

    // Build lane nodes.
    let mut nodes = vec![lead_node];
    let mut lane_active_items: Vec<ActiveItem> = Vec::new();
    for lane in lanes {
        let (node, items) = finalize_lane(lane, now_ms, bridge_online, settings);
        lane_active_items.extend(items);
        nodes.push(node);
    }

    // `hiddenLanes` is applied by the UI (graph/list) so the Settings modal
    // can list every lane and let the user unhide it. The snapshot therefore
    // always contains all nodes.
    let summary = compute_summary(&nodes);

    let mut active_items = lead_active_items;
    active_items.extend(lane_active_items);
    active_items.sort_by(|a, b| b.started_at.cmp(&a.started_at));

    let heartbeat_age_ms = bridge.map(|b| now_ms - b.heartbeat_at);
    let dsh = DshInfo {
        online: bridge_online,
        heartbeat_age_ms,
        version: bridge.and_then(|b| b.dsh_version.clone()),
        pid: bridge.and_then(|b| b.pid),
        state_path: settings.dsh_state_path.clone(),
    };

    Snapshot {
        generated_at: now_ms,
        dsh,
        error_window_ms: settings.error_window_ms,
        summary,
        nodes,
        active_items,
    }
}

fn lane_from_bridge(bl: &BridgeLane, index: usize) -> LaneBuilder {
    let (default_name, default_kind) = FALLBACK_CATALOG
        .iter()
        .find(|(id, _, _)| *id == bl.id)
        .map(|(_, n, k)| (n.to_string(), k.to_string()))
        .unwrap_or_else(|| (humanize_lane_id(&bl.id), "generic".to_string()));

    let active_runs: Vec<Run> = bl.active_runs.iter().map(run_from_bridge_active).collect();
    let recent_runs: Vec<Run> = bl
        .recent_runs
        .iter()
        .map(run_from_bridge_recent)
        .take(10)
        .collect();

    LaneBuilder {
        id: bl.id.clone(),
        name: bl.name.clone().unwrap_or(default_name),
        kind: bl.kind.clone().unwrap_or(default_kind),
        tool: bl.tool.clone(),
        provider: bl.provider.clone(),
        active_runs,
        recent_runs,
        active_processes: Vec::new(),
        recent_external_sessions: Vec::new(),
        last_started_at: bl.last_started_at,
        last_ended_at: bl.last_ended_at,
        last_outcome: bl.last_outcome.clone(),
        last_error: bl.last_error.clone().map(ErrorInfo::from),
        dsh_owned: true,
        origin: LaneOrigin::Bridge(index),
    }
}

fn run_from_bridge_active(r: &crate::models::BridgeRun) -> Run {
    Run {
        run_id: r.run_id.clone(),
        session_id: r.session_id.clone().unwrap_or_default(),
        parent_session_id: r.parent_session_id.clone().unwrap_or_default(),
        provider: r.provider.clone().unwrap_or_default(),
        tool: r.tool.clone(),
        task_title: r.task_title.clone().unwrap_or_default(),
        model: r.model.clone().map(Model::from),
        local: r.local,
        started_at: r.started_at,
        ended_at: r.ended_at,
        elapsed_ms: r.elapsed_ms,
        outcome: Some(r.outcome.clone().unwrap_or_else(|| "running".to_string())),
        error: r.error.clone(),
        source: "dsh-bridge".to_string(),
    }
}

fn run_from_bridge_recent(r: &crate::models::BridgeRun) -> Run {
    Run {
        run_id: r.run_id.clone(),
        session_id: r.session_id.clone().unwrap_or_default(),
        parent_session_id: r.parent_session_id.clone().unwrap_or_default(),
        provider: r.provider.clone().unwrap_or_default(),
        tool: r.tool.clone(),
        task_title: r.task_title.clone().unwrap_or_default(),
        model: r.model.clone().map(Model::from),
        local: r.local,
        started_at: r.started_at,
        ended_at: r.ended_at,
        elapsed_ms: r.elapsed_ms,
        outcome: r.outcome.clone(),
        error: r.error.clone(),
        source: "dsh-bridge".to_string(),
    }
}

fn find_or_create_external_lane<'a>(
    lanes: &'a mut Vec<LaneBuilder>,
    lane_id: &str,
    kind_hint: &str,
    profile: Option<&str>,
) -> &'a mut LaneBuilder {
    if let Some(idx) = lanes.iter().position(|l| l.id == lane_id) {
        return &mut lanes[idx];
    }
    let kind = if kind_hint == "codex" { "codex" } else { "claude" };
    let name = if lane_id == DEFAULT_EXTERNAL_CLAUDE_LANE_ID && kind_hint != "codex" {
        DEFAULT_EXTERNAL_CLAUDE_LANE_NAME.to_string()
    } else {
        FALLBACK_CATALOG
            .iter()
            .find(|(id, _, _)| *id == lane_id)
            .map(|(_, n, _)| n.to_string())
            .unwrap_or_else(|| humanize_lane_id(lane_id))
    };
    let provider = format!("external:{}", profile.unwrap_or("default"));
    lanes.push(LaneBuilder {
        id: lane_id.to_string(),
        name,
        kind: kind.to_string(),
        tool: None,
        provider: Some(provider),
        active_runs: Vec::new(),
        recent_runs: Vec::new(),
        active_processes: Vec::new(),
        recent_external_sessions: Vec::new(),
        last_started_at: None,
        last_ended_at: None,
        last_outcome: None,
        last_error: None,
        dsh_owned: false,
        origin: LaneOrigin::External,
    });
    lanes.last_mut().unwrap()
}

fn sort_lanes(lanes: &mut [LaneBuilder]) {
    lanes.sort_by(compare_lane_order);
}

fn compare_lane_order(a: &LaneBuilder, b: &LaneBuilder) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    use LaneOrigin::{Bridge, External, Fallback};
    match (a.origin, b.origin) {
        (Bridge(ia), Bridge(ib)) => ia.cmp(&ib),
        (Bridge(_), _) => Ordering::Less,
        (_, Bridge(_)) => Ordering::Greater,
        (Fallback(ia), Fallback(ib)) => ia.cmp(&ib),
        (Fallback(_), _) => Ordering::Less,
        (_, Fallback(_)) => Ordering::Greater,
        (External, External) => a.id.cmp(&b.id),
    }
}

fn build_lead_node(
    now_ms: i64,
    bridge: Option<&BridgeState>,
    bridge_online: bool,
    settings: &Settings,
) -> (Node, Vec<ActiveItem>) {
    let lead = bridge.and_then(|b| b.lead.as_ref());

    let sessions: Vec<LeadSession> = lead
        .map(|l| {
            l.sessions
                .iter()
                .map(|s| LeadSession {
                    id: s.id.clone(),
                    title: s.title.clone(),
                    cwd: s.cwd.clone(),
                    agent_preset: s.agent_preset.clone(),
                    model: s.model.clone().map(Model::from),
                    status: s.status.clone(),
                    started_at: s.started_at,
                    elapsed_ms: s.elapsed_ms,
                    last_activity_at: s.last_activity_at.unwrap_or(now_ms),
                    last_error: s.last_error.clone().map(ErrorInfo::from),
                })
                .collect()
        })
        .unwrap_or_default();

    let running_sessions: Vec<&LeadSession> =
        sessions.iter().filter(|s| s.status == "running").collect();
    let active_count = running_sessions.len() as i64;

    let last_error = lead.and_then(|l| l.last_error.clone()).map(ErrorInfo::from);

    let status = if active_count > 0 {
        "active"
    } else if let Some(err) = &last_error {
        if now_ms - err.at <= settings.error_window_ms as i64 {
            "error"
        } else if !bridge_online {
            "offline"
        } else {
            "idle"
        }
    } else if !bridge_online {
        "offline"
    } else {
        "idle"
    };

    let mut active_items = Vec::new();
    for s in &running_sessions {
        let started_at = s.started_at.unwrap_or(s.last_activity_at);
        active_items.push(ActiveItem {
            id: format!("lead:{}", s.id),
            node_id: "lead".to_string(),
            node_name: "DSH Lead".to_string(),
            kind: "lead".to_string(),
            title: s.title.clone().unwrap_or_else(|| "DSH Lead".to_string()),
            model: s.model.clone(),
            session_id: Some(s.id.clone()),
            run_id: None,
            pid: None,
            provider: None,
            started_at,
            elapsed_ms: now_ms - started_at,
        });
    }

    let node = Node {
        id: "lead".to_string(),
        name: "DSH Lead".to_string(),
        kind: "lead".to_string(),
        tool: None,
        provider: None,
        status: status.to_string(),
        active_count,
        sessions: Some(sessions),
        active_runs: Vec::new(),
        active_processes: Vec::new(),
        recent_runs: Vec::new(),
        recent_external_sessions: Vec::new(),
        last_started_at: None,
        last_ended_at: None,
        last_outcome: None,
        last_error,
    };

    (node, active_items)
}

fn finalize_lane(
    lane: LaneBuilder,
    now_ms: i64,
    bridge_online: bool,
    settings: &Settings,
) -> (Node, Vec<ActiveItem>) {
    let active_count = (lane.active_runs.len() + lane.active_processes.len()) as i64;

    let status = if active_count > 0 {
        "active"
    } else if let Some(err) = &lane.last_error {
        if now_ms - err.at <= settings.error_window_ms as i64 {
            "error"
        } else if lane.dsh_owned && !bridge_online && lane.active_processes.is_empty() {
            "offline"
        } else {
            "idle"
        }
    } else if lane.dsh_owned && !bridge_online && lane.active_processes.is_empty() {
        "offline"
    } else {
        "idle"
    };

    let mut active_items = Vec::new();
    for run in &lane.active_runs {
        active_items.push(ActiveItem {
            id: format!("run:{}", run.run_id),
            node_id: lane.id.clone(),
            node_name: lane.name.clone(),
            kind: "run".to_string(),
            title: run.task_title.clone(),
            model: run.model.clone(),
            session_id: Some(run.session_id.clone()),
            run_id: Some(run.run_id.clone()),
            pid: None,
            provider: Some(run.provider.clone()),
            started_at: run.started_at,
            elapsed_ms: now_ms - run.started_at,
        });
    }
    for process in &lane.active_processes {
        // Match a recent external session for this lane to surface its
        // model, if any (sessions are not pid-addressable). Prefer the model
        // resolved for this process/lane from CLI configuration.
        let model = process.model.clone().or_else(|| {
            lane.recent_external_sessions
                .iter()
                .find_map(|s| s.model.clone())
        });
        let title = match process.kind.as_str() {
            "codex" => "Codex".to_string(),
            _ => match &process.profile {
                Some(p) => format!("Claude ({p})"),
                None => "Claude".to_string(),
            },
        };
        active_items.push(ActiveItem {
            id: format!("process:{}", process.pid),
            node_id: lane.id.clone(),
            node_name: lane.name.clone(),
            kind: "process".to_string(),
            title,
            model,
            session_id: None,
            run_id: None,
            pid: Some(process.pid),
            provider: process.profile.as_ref().map(|p| format!("external:{p}")),
            started_at: process.started_at,
            elapsed_ms: now_ms - process.started_at,
        });
    }

    let node = Node {
        id: lane.id,
        name: lane.name,
        kind: lane.kind,
        tool: lane.tool,
        provider: lane.provider,
        status: status.to_string(),
        active_count,
        sessions: None,
        active_runs: lane.active_runs,
        active_processes: lane.active_processes,
        recent_runs: lane.recent_runs,
        recent_external_sessions: lane.recent_external_sessions,
        last_started_at: lane.last_started_at,
        last_ended_at: lane.last_ended_at,
        last_outcome: lane.last_outcome,
        last_error: lane.last_error,
    };

    (node, active_items)
}

fn compute_summary(nodes: &[Node]) -> Summary {
    let mut summary = Summary {
        total: nodes.len() as i64,
        ..Default::default()
    };
    for n in nodes {
        match n.status.as_str() {
            "active" => summary.active += 1,
            "idle" => summary.idle += 1,
            "error" => summary.error += 1,
            "offline" => summary.offline += 1,
            _ => {}
        }
    }
    summary
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        BridgeError, BridgeLead, BridgeModel, BridgeRun, BridgeSession, LaneModel,
    };

    fn settings() -> Settings {
        Settings::default()
    }

    fn empty_output() -> CollectorOutput {
        CollectorOutput::default()
    }

    fn bridge_with_lanes(lanes: Vec<BridgeLane>) -> BridgeState {
        BridgeState {
            schema_version: 1,
            source: Some("dsh-bridge".to_string()),
            instance_id: Some("dsh-1".to_string()),
            dsh_version: Some("0.4.0-rc.2".to_string()),
            pid: Some(71056),
            started_at: Some(1_767_000_000_000),
            heartbeat_at: 1_767_077_123_456,
            lead: Some(BridgeLead {
                id: "lead".to_string(),
                name: "DSH Lead".to_string(),
                active_sessions: 0,
                sessions: Vec::new(),
                last_error: None,
            }),
            lanes,
            summary: None,
        }
    }

    fn base_lane(id: &str) -> BridgeLane {
        BridgeLane {
            id: id.to_string(),
            name: None,
            kind: None,
            tool: Some(format!("subagent_{}", id.replace('-', "_"))),
            provider: Some(id.to_string()),
            running: 0,
            active_runs: Vec::new(),
            last_started_at: None,
            last_ended_at: None,
            last_outcome: None,
            last_error: None,
            recent_runs: Vec::new(),
        }
    }

    const NOW: i64 = 1_767_077_123_456;

    #[test]
    fn lane_with_active_run_is_active() {
        let mut lane = base_lane("claude-alpha");
        lane.active_runs.push(BridgeRun {
            run_id: "run_1".to_string(),
            session_id: Some("sess_1".to_string()),
            parent_session_id: Some("parent_1".to_string()),
            provider: Some("claude-alpha".to_string()),
            tool: Some("subagent_claude_alpha".to_string()),
            task_title: Some("Do work".to_string()),
            model: Some(BridgeModel {
                provider: "anthropic".to_string(),
                model: "claude-sonnet-4-5".to_string(),
                reasoning_effort: None,
            }),
            local: false,
            started_at: NOW - 10_000,
            ended_at: None,
            elapsed_ms: Some(10_000),
            outcome: None,
            error: None,
        });
        let bridge = bridge_with_lanes(vec![lane]);
        let snapshot = build_snapshot(NOW, Some(&bridge), true, &empty_output(), &settings());
        let node = snapshot.nodes.iter().find(|n| n.id == "claude-alpha").unwrap();
        assert_eq!(node.status, "active");
        assert_eq!(node.active_count, 1);
    }

    #[test]
    fn lane_with_no_activity_and_no_error_is_idle() {
        let lane = base_lane("claude-alpha");
        let bridge = bridge_with_lanes(vec![lane]);
        let snapshot = build_snapshot(NOW, Some(&bridge), true, &empty_output(), &settings());
        let node = snapshot.nodes.iter().find(|n| n.id == "claude-alpha").unwrap();
        assert_eq!(node.status, "idle");
    }

    #[test]
    fn lane_with_recent_error_is_error() {
        let mut lane = base_lane("claude-alpha");
        lane.last_error = Some(BridgeError {
            message: "boom".to_string(),
            at: NOW - 60_000, // 1 minute ago, within default 5m window
        });
        let bridge = bridge_with_lanes(vec![lane]);
        let snapshot = build_snapshot(NOW, Some(&bridge), true, &empty_output(), &settings());
        let node = snapshot.nodes.iter().find(|n| n.id == "claude-alpha").unwrap();
        assert_eq!(node.status, "error");
    }

    #[test]
    fn error_window_boundary_within_5min_is_error() {
        let mut lane = base_lane("claude-alpha");
        lane.last_error = Some(BridgeError {
            message: "boom".to_string(),
            at: NOW - 300_000, // exactly 5 minutes ago
        });
        let bridge = bridge_with_lanes(vec![lane]);
        let snapshot = build_snapshot(NOW, Some(&bridge), true, &empty_output(), &settings());
        let node = snapshot.nodes.iter().find(|n| n.id == "claude-alpha").unwrap();
        assert_eq!(node.status, "error");
    }

    #[test]
    fn error_window_boundary_older_than_5min_is_idle() {
        let mut lane = base_lane("claude-alpha");
        lane.last_error = Some(BridgeError {
            message: "boom".to_string(),
            at: NOW - 300_001, // just over 5 minutes ago
        });
        let bridge = bridge_with_lanes(vec![lane]);
        let snapshot = build_snapshot(NOW, Some(&bridge), true, &empty_output(), &settings());
        let node = snapshot.nodes.iter().find(|n| n.id == "claude-alpha").unwrap();
        assert_eq!(node.status, "idle");
    }

    #[test]
    fn custom_error_window_ms_is_respected() {
        let mut lane = base_lane("claude-alpha");
        lane.last_error = Some(BridgeError {
            message: "boom".to_string(),
            at: NOW - 20_000,
        });
        let bridge = bridge_with_lanes(vec![lane]);
        let mut s = settings();
        s.error_window_ms = 10_000; // 10s window; 20s-old error should be idle
        let snapshot = build_snapshot(NOW, Some(&bridge), true, &empty_output(), &s);
        let node = snapshot.nodes.iter().find(|n| n.id == "claude-alpha").unwrap();
        assert_eq!(node.status, "idle");

        let mut s2 = settings();
        s2.error_window_ms = 30_000; // 30s window; 20s-old error should be error
        let snapshot2 = build_snapshot(NOW, Some(&bridge), true, &empty_output(), &s2);
        let node2 = snapshot2.nodes.iter().find(|n| n.id == "claude-alpha").unwrap();
        assert_eq!(node2.status, "error");
    }

    #[test]
    fn dsh_offline_makes_lead_and_lanes_offline() {
        let snapshot = build_snapshot(NOW, None, false, &empty_output(), &settings());
        let lead = snapshot.nodes.iter().find(|n| n.id == "lead").unwrap();
        assert_eq!(lead.status, "offline");
        let lane = snapshot.nodes.iter().find(|n| n.id == "fork").unwrap();
        assert_eq!(lane.status, "offline");
        // Offline fallback only exposes the generic built-in lanes.
        let ids: Vec<&str> = snapshot.nodes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, vec!["lead", "fork", "subagent"]);
        assert!(snapshot.nodes.iter().all(|n| n.status == "offline"));
    }

    #[test]
    fn external_process_keeps_lane_active_while_bridge_offline() {
        let mut output = empty_output();
        output.processes.push(ExternalProcess {
            pid: 999,
            ppid: Some(1),
            kind: "claude".to_string(),
            profile: Some("alpha".to_string()),
            started_at: NOW - 5_000,
            elapsed_ms: 5_000,
            command: "claude".to_string(),
            model: None,
        });
        let snapshot = build_snapshot(NOW, None, false, &output, &settings());
        let lane = snapshot.nodes.iter().find(|n| n.id == "claude-alpha").unwrap();
        assert_eq!(lane.status, "active");
        assert_eq!(lane.active_count, 1);

        // Lead is still offline since it has no external equivalent.
        let lead = snapshot.nodes.iter().find(|n| n.id == "lead").unwrap();
        assert_eq!(lead.status, "offline");
    }

    #[test]
    fn hidden_lanes_remain_in_snapshot_for_settings_ui() {
        let mut s = settings();
        s.hidden_lanes = vec!["fork".to_string(), "subagent".to_string()];
        let snapshot = build_snapshot(NOW, None, false, &empty_output(), &s);
        // Hiding is a frontend concern so Settings can still list every lane
        // (checked = hidden) and let the user unhide it.
        assert!(snapshot.nodes.iter().any(|n| n.id == "fork"));
        assert!(snapshot.nodes.iter().any(|n| n.id == "subagent"));
        assert_eq!(snapshot.summary.total, FALLBACK_CATALOG.len() as i64 + 1);
    }

    #[test]
    fn include_external_false_ignores_external_attachments() {
        let mut output = empty_output();
        output.processes.push(ExternalProcess {
            pid: 999,
            ppid: Some(1),
            kind: "claude".to_string(),
            profile: Some("alpha".to_string()),
            started_at: NOW - 5_000,
            elapsed_ms: 5_000,
            command: "claude".to_string(),
            model: None,
        });
        let mut s = settings();
        s.include_external = false;
        let snapshot = build_snapshot(NOW, None, false, &output, &s);
        // The lane only exists because of the external process, so it must
        // not be created when external collection is disabled.
        assert!(snapshot.nodes.iter().all(|n| n.id != "claude-alpha"));
        let fork = snapshot.nodes.iter().find(|n| n.id == "fork").unwrap();
        assert_eq!(fork.active_processes.len(), 0);
        assert_eq!(fork.status, "offline");
    }

    #[test]
    fn summary_counts_active_idle_error_offline() {
        let mut lane_active = base_lane("claude-alpha");
        lane_active.active_runs.push(BridgeRun {
            run_id: "r1".to_string(),
            session_id: None,
            parent_session_id: None,
            provider: Some("claude-alpha".to_string()),
            tool: None,
            task_title: Some("t".to_string()),
            model: None,
            local: false,
            started_at: NOW - 1000,
            ended_at: None,
            elapsed_ms: None,
            outcome: None,
            error: None,
        });
        let mut lane_error = base_lane("claude-beta");
        lane_error.last_error = Some(BridgeError {
            message: "e".to_string(),
            at: NOW - 1000,
        });
        let lane_idle = base_lane("claude-gamma");
        let bridge = bridge_with_lanes(vec![lane_active, lane_error, lane_idle]);
        let snapshot = build_snapshot(NOW, Some(&bridge), true, &empty_output(), &settings());
        assert_eq!(snapshot.summary.active, 1);
        assert_eq!(snapshot.summary.error, 1);
        // The generic fallback lanes (fork, subagent) and the lead are idle
        // since bridge is online and they have no error/activity.
        assert!(snapshot.summary.idle >= 1);
        assert_eq!(snapshot.summary.offline, 0);
        assert_eq!(snapshot.summary.total, snapshot.nodes.len() as i64);
    }

    #[test]
    fn active_items_sorted_newest_first() {
        let mut lane = base_lane("claude-alpha");
        lane.active_runs.push(BridgeRun {
            run_id: "old".to_string(),
            session_id: Some("s1".to_string()),
            parent_session_id: Some("p1".to_string()),
            provider: Some("claude-alpha".to_string()),
            tool: None,
            task_title: Some("old task".to_string()),
            model: None,
            local: false,
            started_at: NOW - 60_000,
            ended_at: None,
            elapsed_ms: None,
            outcome: None,
            error: None,
        });
        lane.active_runs.push(BridgeRun {
            run_id: "new".to_string(),
            session_id: Some("s2".to_string()),
            parent_session_id: Some("p2".to_string()),
            provider: Some("claude-alpha".to_string()),
            tool: None,
            task_title: Some("new task".to_string()),
            model: None,
            local: false,
            started_at: NOW - 1_000,
            ended_at: None,
            elapsed_ms: None,
            outcome: None,
            error: None,
        });
        let lead = BridgeLead {
            id: "lead".to_string(),
            name: "DSH Lead".to_string(),
            active_sessions: 1,
            sessions: vec![BridgeSession {
                id: "lead-sess".to_string(),
                title: Some("Lead task".to_string()),
                cwd: None,
                agent_preset: None,
                model: None,
                status: "running".to_string(),
                started_at: Some(NOW - 30_000),
                elapsed_ms: Some(30_000),
                last_activity_at: Some(NOW),
                last_error: None,
            }],
            last_error: None,
        };
        let mut bridge = bridge_with_lanes(vec![lane]);
        bridge.lead = Some(lead);
        let snapshot = build_snapshot(NOW, Some(&bridge), true, &empty_output(), &settings());
        let ids: Vec<&str> = snapshot.active_items.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(ids, vec!["run:new", "lead:lead-sess", "run:old"]);
    }

    #[test]
    fn recent_external_sessions_mapped_onto_lane() {
        let mut output = empty_output();
        output.sessions.push(ExternalSession {
            id: "sess-abc".to_string(),
            provider: "claude".to_string(),
            profile: Some("alpha".to_string()),
            path: "/tmp/sess-abc.jsonl".to_string(),
            model: Some(Model {
                provider: "anthropic".to_string(),
                model: "claude-sonnet-4-5".to_string(),
                reasoning_effort: None,
            }),
            task_title: Some("Investigate bug".to_string()),
            started_at: Some(NOW - 120_000),
            last_activity_at: NOW - 5_000,
            elapsed_ms: Some(115_000),
            active: false,
        });
        let snapshot = build_snapshot(NOW, None, false, &output, &settings());
        let lane = snapshot.nodes.iter().find(|n| n.id == "claude-alpha").unwrap();
        assert_eq!(lane.recent_external_sessions.len(), 1);
        assert_eq!(lane.recent_external_sessions[0].id, "sess-abc");
    }

    fn external_session(id: &str, profile: Option<&str>, last_activity_at: i64) -> ExternalSession {
        ExternalSession {
            id: id.to_string(),
            provider: "claude".to_string(),
            profile: profile.map(|p| p.to_string()),
            path: format!("/tmp/{id}.jsonl"),
            model: None,
            task_title: Some("Demo task".to_string()),
            started_at: Some(last_activity_at - 60_000),
            last_activity_at,
            elapsed_ms: Some(60_000),
            active: false,
        }
    }

    #[test]
    fn default_external_claude_lane_is_named_claude_desktop_when_fresh() {
        let mut output = empty_output();
        output.sessions.push(external_session("sess-fresh", None, NOW - 29 * 60_000));
        let snapshot = build_snapshot(NOW, None, false, &output, &settings());
        let lane = snapshot
            .nodes
            .iter()
            .find(|n| n.id == "claude")
            .expect("fresh Claude Desktop lane should exist");
        assert_eq!(lane.name, "Claude Desktop");
        assert_eq!(lane.provider.as_deref(), Some("external:default"));
        assert_eq!(lane.status, "idle");
        assert_eq!(lane.recent_external_sessions.len(), 1);
    }

    #[test]
    fn default_external_claude_lane_freshness_boundary_is_30_minutes() {
        let mut fresh = empty_output();
        fresh
            .sessions
            .push(external_session("sess-boundary", None, NOW - EXTERNAL_DEFAULT_FRESH_WINDOW_MS));
        let snapshot = build_snapshot(NOW, None, false, &fresh, &settings());
        assert!(snapshot.nodes.iter().any(|n| n.id == "claude" && n.name == "Claude Desktop"));

        let mut stale = empty_output();
        stale.sessions.push(external_session(
            "sess-stale",
            None,
            NOW - EXTERNAL_DEFAULT_FRESH_WINDOW_MS - 1,
        ));
        let snapshot = build_snapshot(NOW, None, false, &stale, &settings());
        assert!(!snapshot.nodes.iter().any(|n| n.id == "claude"));
    }

    #[test]
    fn stale_default_claude_lane_appears_when_default_process_is_alive() {
        let mut output = empty_output();
        output.sessions.push(external_session("sess-old", None, NOW - 2 * 60 * 60_000));
        output.processes.push(ExternalProcess {
            pid: 4242,
            ppid: Some(1),
            kind: "claude".to_string(),
            profile: None,
            started_at: NOW - 14 * 60_000,
            elapsed_ms: 14 * 60_000,
            command: "claude".to_string(),
            model: None,
        });
        let snapshot = build_snapshot(NOW, None, false, &output, &settings());
        let lane = snapshot
            .nodes
            .iter()
            .find(|n| n.id == "claude")
            .expect("live default process should show the lane");
        assert_eq!(lane.name, "Claude Desktop");
        assert_eq!(lane.status, "active");
        assert_eq!(lane.active_processes.len(), 1);
        assert_eq!(lane.recent_external_sessions.len(), 1);
    }

    #[test]
    fn lead_active_when_running_session_present() {
        let mut bridge = bridge_with_lanes(vec![]);
        bridge.lead = Some(BridgeLead {
            id: "lead".to_string(),
            name: "DSH Lead".to_string(),
            active_sessions: 1,
            sessions: vec![BridgeSession {
                id: "s1".to_string(),
                title: None,
                cwd: None,
                agent_preset: None,
                model: None,
                status: "running".to_string(),
                started_at: Some(NOW - 1000),
                elapsed_ms: Some(1000),
                last_activity_at: Some(NOW),
                last_error: None,
            }],
            last_error: None,
        });
        let snapshot = build_snapshot(NOW, Some(&bridge), true, &empty_output(), &settings());
        let lead = snapshot.nodes.iter().find(|n| n.id == "lead").unwrap();
        assert_eq!(lead.status, "active");
        assert_eq!(lead.active_count, 1);
    }

    #[test]
    fn lead_error_when_last_error_within_window_and_not_running() {
        let mut bridge = bridge_with_lanes(vec![]);
        bridge.lead = Some(BridgeLead {
            id: "lead".to_string(),
            name: "DSH Lead".to_string(),
            active_sessions: 0,
            sessions: Vec::new(),
            last_error: Some(BridgeError {
                message: "lead failed".to_string(),
                at: NOW - 1000,
            }),
        });
        let snapshot = build_snapshot(NOW, Some(&bridge), true, &empty_output(), &settings());
        let lead = snapshot.nodes.iter().find(|n| n.id == "lead").unwrap();
        assert_eq!(lead.status, "error");
    }

    #[test]
    fn fallback_catalog_used_when_bridge_offline() {
        let snapshot = build_snapshot(NOW, None, false, &empty_output(), &settings());
        // lead + generic fallback lanes only; configured lanes come from the bridge.
        assert_eq!(snapshot.nodes.len(), 1 + FALLBACK_CATALOG.len());
        assert_eq!(snapshot.nodes[0].id, "lead");
        assert_eq!(snapshot.nodes[1].id, "fork");
        assert_eq!(snapshot.nodes[1].name, "Fork");
        assert_eq!(snapshot.nodes[2].id, "subagent");
        assert_eq!(snapshot.nodes[2].name, "Subagent");
        assert!(snapshot.nodes.iter().all(|n| n.status == "offline"));
    }

    #[test]
    fn preserves_bridge_order_then_fallback_then_external_sorted() {
        let bridge = bridge_with_lanes(vec![
            base_lane("claude-gamma"),
            base_lane("claude-alpha"),
            base_lane("codex"),
        ]);
        let mut output = empty_output();
        for (pid, profile) in [(100, "zulu"), (101, "beta")] {
            output.processes.push(ExternalProcess {
                pid,
                ppid: Some(1),
                kind: "claude".to_string(),
                profile: Some(profile.to_string()),
                started_at: NOW - 1_000,
                elapsed_ms: 1_000,
                command: "claude".to_string(),
                model: None,
            });
        }
        let snapshot = build_snapshot(NOW, Some(&bridge), true, &output, &settings());
        let ids: Vec<&str> = snapshot.nodes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "lead",
                "claude-gamma",
                "claude-alpha",
                "codex",
                "fork",
                "subagent",
                "claude-beta",
                "claude-zulu",
            ]
        );
    }

    #[test]
    fn bridge_payload_lane_name_kind_and_provider_are_kept() {
        let mut lane = base_lane("claude-delta");
        lane.name = Some("Claude Delta".to_string());
        lane.kind = Some("claude".to_string());
        lane.provider = Some("claude-delta".to_string());
        let bridge = bridge_with_lanes(vec![lane]);
        let snapshot = build_snapshot(NOW, Some(&bridge), true, &empty_output(), &settings());
        let node = snapshot
            .nodes
            .iter()
            .find(|n| n.id == "claude-delta")
            .unwrap();
        assert_eq!(node.name, "Claude Delta");
        assert_eq!(node.kind, "claude");
        assert_eq!(node.provider.as_deref(), Some("claude-delta"));
    }

    #[test]
    fn lane_models_fill_missing_run_and_process_models() {
        let mut lane = base_lane("claude-alpha");
        lane.active_runs.push(BridgeRun {
            run_id: "run_model".to_string(),
            session_id: Some("sess_m".to_string()),
            parent_session_id: Some("parent_m".to_string()),
            provider: Some("claude-alpha".to_string()),
            tool: Some("subagent_claude_alpha".to_string()),
            task_title: Some("Model check".to_string()),
            model: None,
            local: false,
            started_at: NOW - 5_000,
            ended_at: None,
            elapsed_ms: Some(5_000),
            outcome: None,
            error: None,
        });
        let bridge = bridge_with_lanes(vec![lane]);
        let model = Model {
            provider: "anthropic".to_string(),
            model: "opus[1m]".to_string(),
            reasoning_effort: None,
        };
        let mut output = empty_output();
        output.lane_models.push(LaneModel {
            lane_id: "claude-alpha".to_string(),
            model: model.clone(),
        });
        output.processes.push(ExternalProcess {
            pid: 500,
            ppid: Some(1),
            kind: "claude".to_string(),
            profile: Some("alpha".to_string()),
            started_at: NOW - 3_000,
            elapsed_ms: 3_000,
            command: "claude".to_string(),
            model: None,
        });

        let snapshot = build_snapshot(NOW, Some(&bridge), true, &output, &settings());
        let node = snapshot.nodes.iter().find(|n| n.id == "claude-alpha").unwrap();
        assert_eq!(node.active_runs[0].model.as_ref(), Some(&model));
        assert_eq!(node.active_processes[0].model.as_ref(), Some(&model));
        let process_item = snapshot
            .active_items
            .iter()
            .find(|i| i.kind == "process")
            .unwrap();
        assert_eq!(process_item.model.as_ref(), Some(&model));
        let run_item = snapshot
            .active_items
            .iter()
            .find(|i| i.kind == "run")
            .unwrap();
        assert_eq!(run_item.model.as_ref(), Some(&model));
    }

    #[test]
    fn codex_lane_model_fills_active_run() {
        let mut lane = base_lane("codex");
        lane.active_runs.push(BridgeRun {
            run_id: "run_codex".to_string(),
            session_id: Some("sess_c".to_string()),
            parent_session_id: Some("parent_c".to_string()),
            provider: Some("codex".to_string()),
            tool: Some("subagent_codex".to_string()),
            task_title: Some("Codex task".to_string()),
            model: None,
            local: false,
            started_at: NOW - 2_000,
            ended_at: None,
            elapsed_ms: Some(2_000),
            outcome: None,
            error: None,
        });
        let bridge = bridge_with_lanes(vec![lane]);
        let model = Model {
            provider: "openai".to_string(),
            model: "gpt-6.3-astra".to_string(),
            reasoning_effort: None,
        };
        let mut output = empty_output();
        output.lane_models.push(LaneModel {
            lane_id: "codex".to_string(),
            model: model.clone(),
        });
        let snapshot = build_snapshot(NOW, Some(&bridge), true, &output, &settings());
        let node = snapshot.nodes.iter().find(|n| n.id == "codex").unwrap();
        assert_eq!(node.active_runs[0].model.as_ref(), Some(&model));
    }

    fn active_run(run_id: &str, started_at: i64, model: Option<Model>) -> BridgeRun {
        BridgeRun {
            run_id: run_id.to_string(),
            session_id: Some(format!("sess_{run_id}")),
            parent_session_id: Some("parent".to_string()),
            provider: Some("claude-cma".to_string()),
            tool: Some("subagent_claude_cma".to_string()),
            task_title: Some("Live model".to_string()),
            model: model.map(|m| BridgeModel {
                provider: m.provider,
                model: m.model,
                reasoning_effort: m.reasoning_effort,
            }),
            local: false,
            started_at,
            ended_at: None,
            elapsed_ms: Some(NOW - started_at),
            outcome: None,
            error: None,
        }
    }

    fn claude_process(pid: i64, profile: &str, started_at: i64, model: Option<Model>) -> ExternalProcess {
        ExternalProcess {
            pid,
            ppid: Some(1),
            kind: "claude".to_string(),
            profile: Some(profile.to_string()),
            started_at,
            elapsed_ms: NOW - started_at,
            command: "claude".to_string(),
            model,
        }
    }

    #[test]
    fn active_run_takes_model_from_closest_modeled_process_in_same_lane() {
        let opus = Model {
            provider: "anthropic".to_string(),
            model: "opus[1m]".to_string(),
            reasoning_effort: None,
        };
        let sonnet = Model {
            provider: "anthropic".to_string(),
            model: "sonnet".to_string(),
            reasoning_effort: None,
        };
        let mut lane = base_lane("claude-cma");
        lane.active_runs
            .push(active_run("run_live", NOW - 5_000, None));
        let bridge = bridge_with_lanes(vec![lane]);

        let mut output = empty_output();
        output.lane_models.push(LaneModel {
            lane_id: "claude-cma".to_string(),
            model: opus.clone(),
        });
        // Closest process is unmodeled and must be ignored for run selection.
        output.processes.push(claude_process(600, "cma", NOW - 5_000, None));
        // Second closest modeled process (opus) is farther than the sonnet one.
        output.processes.push(claude_process(601, "cma", NOW - 1_000, Some(opus.clone())));
        output.processes.push(claude_process(602, "cma", NOW - 4_900, Some(sonnet.clone())));

        let snapshot = build_snapshot(NOW, Some(&bridge), true, &output, &settings());
        let node = snapshot
            .nodes
            .iter()
            .find(|n| n.id == "claude-cma")
            .expect("claude-cma lane");

        assert_eq!(node.active_runs[0].model.as_ref(), Some(&sonnet));
        let process = |pid: i64| {
            node.active_processes
                .iter()
                .find(|p| p.pid == pid)
                .expect("process present")
        };
        assert_eq!(process(600).model.as_ref(), Some(&opus));
        assert_eq!(process(601).model.as_ref(), Some(&opus));
        assert_eq!(process(602).model.as_ref(), Some(&sonnet));

        let run_item = snapshot
            .active_items
            .iter()
            .find(|i| i.id == "run:run_live")
            .expect("run active item");
        assert_eq!(run_item.model.as_ref(), Some(&sonnet));
        let sonnet_item = snapshot
            .active_items
            .iter()
            .find(|i| i.id == "process:602")
            .expect("process active item");
        assert_eq!(sonnet_item.model.as_ref(), Some(&sonnet));
    }

    #[test]
    fn active_run_falls_back_to_lane_model_when_no_process_model_exists() {
        let opus = Model {
            provider: "anthropic".to_string(),
            model: "opus[1m]".to_string(),
            reasoning_effort: None,
        };
        let mut lane = base_lane("claude-cma");
        lane.active_runs
            .push(active_run("run_fallback", NOW - 5_000, None));
        let bridge = bridge_with_lanes(vec![lane]);

        let mut output = empty_output();
        output.lane_models.push(LaneModel {
            lane_id: "claude-cma".to_string(),
            model: opus.clone(),
        });
        output.processes.push(claude_process(700, "cma", NOW - 4_000, None));

        let snapshot = build_snapshot(NOW, Some(&bridge), true, &output, &settings());
        let node = snapshot
            .nodes
            .iter()
            .find(|n| n.id == "claude-cma")
            .expect("claude-cma lane");
        assert_eq!(node.active_runs[0].model.as_ref(), Some(&opus));
        assert_eq!(node.active_processes[0].model.as_ref(), Some(&opus));
        let run_item = snapshot
            .active_items
            .iter()
            .find(|i| i.id == "run:run_fallback")
            .expect("run active item");
        assert_eq!(run_item.model.as_ref(), Some(&opus));
    }

    #[test]
    fn active_run_existing_model_is_not_overwritten_by_process_model() {
        let explicit = Model {
            provider: "anthropic".to_string(),
            model: "opus[1m]".to_string(),
            reasoning_effort: None,
        };
        let sonnet = Model {
            provider: "anthropic".to_string(),
            model: "sonnet".to_string(),
            reasoning_effort: None,
        };
        let mut lane = base_lane("claude-cma");
        lane.active_runs
            .push(active_run("run_explicit", NOW - 5_000, Some(explicit.clone())));
        let bridge = bridge_with_lanes(vec![lane]);

        let mut output = empty_output();
        output.processes.push(claude_process(800, "cma", NOW - 5_000, Some(sonnet)));

        let snapshot = build_snapshot(NOW, Some(&bridge), true, &output, &settings());
        let node = snapshot
            .nodes
            .iter()
            .find(|n| n.id == "claude-cma")
            .expect("claude-cma lane");
        assert_eq!(node.active_runs[0].model.as_ref(), Some(&explicit));
    }
}
