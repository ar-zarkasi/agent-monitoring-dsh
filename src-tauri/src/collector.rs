//! External collector: discovers `claude`/`codex` processes outside DSH via
//! `ps`, and best-effort transcript metadata from session JSONL files.
//! `docs/CONTRACT.md` §2.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::bridge_reader::expand_tilde;
use crate::models::{CollectorOutput, ExternalProcess, ExternalSession, LaneModel, Model};

/// Child process names that are MCP helpers / unrelated tooling spawned
/// alongside `claude`/`codex` and must never be treated as an agent process.
const IGNORED_COMMAND_SUBSTRINGS: &[&str] = &[
    "gitea-mcp",
    "figcraft-cli",
    "excalidraw-canvas",
    "go-build",
    "agent-monitoring", // our own app
    "agent_monitoring",
];

/// A parsed `ps eww` line, pre-classification.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PsLine {
    pid: i64,
    ppid: i64,
    etime_secs: i64,
    command: String,
}

/// Parsed classification of a process line.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Lane {
    Claude { profile: Option<String> },
    Codex,
}

/// Run the external collector: `ps eww` + bounded transcript scan.
/// Never panics; any failure (ps unavailable, unreadable transcripts, etc.)
/// yields an empty/partial `CollectorOutput`.
pub fn collect(now: i64) -> CollectorOutput {
    let ps_output = run_ps();
    let lines = ps_output
        .as_deref()
        .map(parse_ps_lines)
        .unwrap_or_default();

    let lane_models = resolve_lane_models();
    let claude_pids: Vec<i64> = lines
        .iter()
        .filter(|line| !is_ignored(&line.command))
        .filter(|line| matches!(classify_line(&line.command), Some((Lane::Claude { .. }, _))))
        .map(|line| line.pid)
        .collect();
    let cwds = resolve_process_cwds(&claude_pids);
    let profiles_root = expand_tilde("~/.claude-profiles");
    let user_settings = expand_tilde("~/.claude/settings.json");
    let mut processes = Vec::new();
    for line in &lines {
        if is_ignored(&line.command) {
            continue;
        }
        if let Some((lane, profile)) = classify_line(&line.command) {
            let started_at = now - line.etime_secs * 1000;
            let (kind, profile_opt) = match lane {
                Lane::Claude { .. } => ("claude".to_string(), profile),
                Lane::Codex => ("codex".to_string(), None),
            };
            let lane_id = match kind.as_str() {
                "codex" => "codex".to_string(),
                _ => match &profile_opt {
                    Some(p) => format!("claude-{p}"),
                    None => "claude".to_string(),
                },
            };
            // Claude project settings follow the process cwd and override
            // profile/user settings; the lane model is the final fallback.
            let model = if kind == "claude" {
                let cwd = cwds.get(&line.pid).map(Path::new);
                resolve_claude_model_with_cwd(
                    cwd,
                    profile_opt.as_deref(),
                    &profiles_root,
                    &user_settings,
                )
                .or_else(|| model_for_lane(&lane_models, &lane_id))
            } else {
                model_for_lane(&lane_models, &lane_id)
            };
            processes.push(ExternalProcess {
                pid: line.pid,
                ppid: Some(line.ppid),
                kind,
                profile: profile_opt,
                started_at,
                elapsed_ms: line.etime_secs * 1000,
                command: line.command.clone(),
                model,
            });
        }
    }

    let sessions = scan_transcripts(now);

    CollectorOutput {
        processes,
        sessions,
        lane_models,
    }
}

fn model_for_lane(lane_models: &[LaneModel], lane_id: &str) -> Option<Model> {
    lane_models
        .iter()
        .find(|lm| lm.lane_id == lane_id)
        .map(|lm| lm.model.clone())
        .or_else(|| {
            // Unknown claude-* profile directories fall back to the shared
            // default Claude settings model.
            if lane_id == "claude" || lane_id.starts_with("claude-") {
                lane_models
                    .iter()
                    .find(|lm| lm.lane_id == "claude")
                    .map(|lm| lm.model.clone())
            } else {
                None
            }
        })
}

/// Resolve the active model for Claude/Codex lanes from CLI configuration:
/// `~/.claude-profiles/<profile>/settings.json` then `~/.claude/settings.json`
/// for Claude, and `~/.codex/config.toml` (falling back to the newest Codex
/// rollout transcript) for Codex. Best effort; None when unavailable.
fn resolve_lane_models() -> Vec<LaneModel> {
    let mut out = Vec::new();
    if let Some(model) = resolve_claude_model(None) {
        out.push(LaneModel {
            lane_id: "claude".to_string(),
            model,
        });
    }
    let profiles_root = expand_tilde("~/.claude-profiles");
    if let Ok(entries) = std::fs::read_dir(&profiles_root) {
        let mut names: Vec<String> = entries
            .flatten()
            .filter(|e| e.path().is_dir())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        for profile in names {
            if let Some(model) = resolve_claude_model(Some(&profile)) {
                out.push(LaneModel {
                    lane_id: format!("claude-{profile}"),
                    model,
                });
            }
        }
    }
    if let Some(model) = resolve_codex_model() {
        out.push(LaneModel {
            lane_id: "codex".to_string(),
            model,
        });
    }
    out
}

fn resolve_claude_model(profile: Option<&str>) -> Option<Model> {
    resolve_claude_model_with_cwd(
        None,
        profile,
        &expand_tilde("~/.claude-profiles"),
        &expand_tilde("~/.claude/settings.json"),
    )
}

/// Resolve a Claude model with precedence:
/// project `.claude/settings.local.json` > project `.claude/settings.json`
/// (nearest ancestor directory first) > profile settings > user settings.
fn resolve_claude_model_with_cwd(
    cwd: Option<&Path>,
    profile: Option<&str>,
    profiles_root: &Path,
    user_settings: &Path,
) -> Option<Model> {
    if let Some(cwd) = cwd {
        if cwd.is_absolute() {
            if let Some(model) = resolve_project_claude_model(cwd) {
                return Some(model);
            }
        }
    }
    if let Some(profile) = profile {
        if let Some(model) =
            read_claude_model_file(&profiles_root.join(profile).join("settings.json"))
        {
            return Some(model);
        }
    }
    read_claude_model_file(user_settings)
}

fn resolve_project_claude_model(cwd: &Path) -> Option<Model> {
    for dir in cwd.ancestors() {
        for relative in [".claude/settings.local.json", ".claude/settings.json"] {
            if let Some(model) = read_claude_model_file(&dir.join(relative)) {
                return Some(model);
            }
        }
    }
    None
}

fn read_claude_model_file(path: &Path) -> Option<Model> {
    let text = std::fs::read_to_string(path).ok()?;
    let model = parse_claude_model_json(&text)?;
    Some(Model {
        provider: "anthropic".to_string(),
        model,
        reasoning_effort: None,
    })
}

fn parse_claude_model_json(text: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    for candidate in [
        value.get("model").and_then(|v| v.as_str()),
        value.pointer("/env/ANTHROPIC_MODEL").and_then(|v| v.as_str()),
    ]
    .into_iter()
    .flatten()
    {
        let model = candidate.trim();
        if !model.is_empty() {
            return Some(model.to_string());
        }
    }
    None
}

fn resolve_codex_model() -> Option<Model> {
    let config = expand_tilde("~/.codex/config.toml");
    if let Ok(text) = std::fs::read_to_string(&config) {
        if let Some(model) = parse_codex_model_toml(&text) {
            return Some(Model {
                provider: "openai".to_string(),
                model,
                reasoning_effort: None,
            });
        }
    }
    let sessions_dir = expand_tilde("~/.codex/sessions");
    let newest = newest_jsonl(&sessions_dir)?;
    let meta = std::fs::metadata(&newest).ok()?;
    let (head, tail) = read_bounded(&newest, meta.len())?;
    let mut model_name = extract_codex_model(&tail).or_else(|| extract_codex_model(&head))?;
    model_name = model_name.trim().to_string();
    if model_name.is_empty() {
        return None;
    }
    Some(Model {
        provider: "openai".to_string(),
        model: model_name,
        reasoning_effort: None,
    })
}

/// Find the model id inside Codex rollout JSONL. Codex stores it under
/// `payload.state.model.model` (and collaboration_mode), with session_meta
/// carrying provenance in `payload.base_instructions.provenance.model`.
fn extract_codex_model(text: &str) -> Option<String> {
    for line in text.lines().rev() {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        for pointer in [
            "/payload/state/model/model",
            "/payload/state/collaboration_mode/model",
            "/payload/model",
        ] {
            if let Some(m) = value.pointer(pointer).and_then(|v| v.as_str()) {
                if !m.trim().is_empty() {
                    return Some(m.to_string());
                }
            }
        }
        if let Some(m) = find_model_string(&value) {
            return Some(m);
        }
    }
    None
}

/// Recursively locate a scalar `"model"` string in a JSON value (bounded
/// depth to avoid pathological structures).
fn find_model_string(value: &serde_json::Value) -> Option<String> {
    fn walk(value: &serde_json::Value, depth: usize) -> Option<String> {
        if depth > 8 {
            return None;
        }
        match value {
            serde_json::Value::Object(map) => {
                if let Some(m) = map.get("model").and_then(|v| v.as_str()) {
                    if !m.trim().is_empty() {
                        return Some(m.to_string());
                    }
                }
                for child in map.values() {
                    if let Some(m) = walk(child, depth + 1) {
                        return Some(m);
                    }
                }
                None
            }
            serde_json::Value::Array(items) => {
                for child in items {
                    if let Some(m) = walk(child, depth + 1) {
                        return Some(m);
                    }
                }
                None
            }
            _ => None,
        }
    }
    walk(value, 0)
}

fn parse_codex_model_toml(text: &str) -> Option<String> {
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('#') {
            continue;
        }
        // A `[table]` / `[[array-of-tables]]` header ends the implicit
        // top-level table. Codex profiles (`[profiles.<name>]`) carry their
        // own `model = "..."` override; that must never be mistaken for the
        // top-level active model, so stop scanning once we leave it.
        if trimmed.starts_with('[') {
            break;
        }
        if !trimmed.starts_with("model") {
            continue;
        }
        let rest = trimmed["model".len()..].trim_start();
        if let Some(after) = rest.strip_prefix('=') {
            let value = after
                .trim()
                .trim_matches('"')
                .trim_matches('\'')
                .trim();
            if !value.is_empty() && !value.contains(char::is_whitespace) {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn run_ps() -> Option<String> {
    let output = std::process::Command::new("ps")
        .args(["eww", "-axo", "pid=,ppid=,etime=,command="])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8(output.stdout).ok()
}

/// Resolve the cwd of each pid via one batched `lsof` call. Best effort:
/// missing lsof, non-zero exit, or unparseable output yields no entry.
fn resolve_process_cwds(pids: &[i64]) -> HashMap<i64, String> {
    if pids.is_empty() {
        return HashMap::new();
    }
    let pid_arg = pids
        .iter()
        .map(|pid| pid.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let output = match std::process::Command::new("lsof")
        .args(["-a", "-d", "cwd", "-Fn", "-p", &pid_arg])
        .output()
    {
        Ok(output) => output,
        Err(_) => return HashMap::new(),
    };
    // lsof can exit non-zero when some pids are gone while still printing
    // valid entries for the rest; parse stdout regardless of exit status.
    parse_lsof_cwd_output(&String::from_utf8_lossy(&output.stdout))
}

/// Parse `lsof -Fn` output into pid -> cwd. Each entry is a `p<pid>` line
/// followed by `fcwd` and an `n<path>` line; empty paths and malformed lines
/// are ignored.
fn parse_lsof_cwd_output(raw: &str) -> HashMap<i64, String> {
    let mut out = HashMap::new();
    let mut current_pid: Option<i64> = None;
    for line in raw.lines() {
        if let Some(pid) = line
            .strip_prefix('p')
            .and_then(|rest| rest.trim().parse::<i64>().ok())
        {
            current_pid = Some(pid);
        } else if let Some(path) = line.strip_prefix('n') {
            if let Some(pid) = current_pid {
                if !path.is_empty() {
                    out.insert(pid, path.to_string());
                }
            }
        }
    }
    out
}

fn is_ignored(command: &str) -> bool {
    IGNORED_COMMAND_SUBSTRINGS
        .iter()
        .any(|needle| command.contains(needle))
}

fn parse_ps_lines(raw: &str) -> Vec<PsLine> {
    raw.lines().filter_map(parse_ps_line).collect()
}

/// Parse one `ps eww -axo pid=,ppid=,etime=,command=` line.
/// Format: `  PID  PPID     ETIME COMMAND...` (whitespace-separated, command
/// is everything remaining, including embedded spaces/env assignments).
fn parse_ps_line(line: &str) -> Option<PsLine> {
    let trimmed = line.trim_start();
    if trimmed.is_empty() {
        return None;
    }
    // Tokenize the first three whitespace-separated fields manually so
    // consecutive spaces (common in `ps` column alignment) don't produce
    // spurious empty tokens, then take the remainder verbatim as command.
    let bytes = trimmed.as_bytes();
    let mut idx = 0usize;
    let pid_start = idx;
    idx = skip_token(bytes, idx);
    let pid: i64 = trimmed[pid_start..idx].parse().ok()?;
    idx = skip_ws(bytes, idx);
    let ppid_start = idx;
    idx = skip_token(bytes, idx);
    let ppid: i64 = trimmed[ppid_start..idx].parse().ok()?;
    idx = skip_ws(bytes, idx);
    let etime_start = idx;
    idx = skip_token(bytes, idx);
    let etime_str = &trimmed[etime_start..idx];
    let etime_secs = parse_etime(etime_str)?;
    idx = skip_ws(bytes, idx);
    let command = trimmed[idx..].to_string();
    if command.is_empty() {
        return None;
    }
    Some(PsLine {
        pid,
        ppid,
        etime_secs,
        command,
    })
}

fn skip_ws(bytes: &[u8], mut idx: usize) -> usize {
    while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
        idx += 1;
    }
    idx
}

fn skip_token(bytes: &[u8], mut idx: usize) -> usize {
    while idx < bytes.len() && !bytes[idx].is_ascii_whitespace() {
        idx += 1;
    }
    idx
}

/// Parse `ps` etime format: `[[dd-]hh:]mm:ss`.
fn parse_etime(s: &str) -> Option<i64> {
    let (days, rest) = match s.split_once('-') {
        Some((d, r)) => (d.parse::<i64>().ok()?, r),
        None => (0, s),
    };
    let fields: Vec<&str> = rest.split(':').collect();
    let (hours, minutes, seconds) = match fields.len() {
        3 => (
            fields[0].parse::<i64>().ok()?,
            fields[1].parse::<i64>().ok()?,
            fields[2].parse::<i64>().ok()?,
        ),
        2 => (
            0,
            fields[0].parse::<i64>().ok()?,
            fields[1].parse::<i64>().ok()?,
        ),
        _ => return None,
    };
    Some(((days * 24 + hours) * 60 + minutes) * 60 + seconds)
}

/// Classify a `ps` command field as claude/codex, extracting the claude
/// profile from `CLAUDE_CONFIG_DIR=<dir>` when present.
///
/// The command field is `env1=val1 env2=val2 ... /path/to/binary args...`
/// (macOS `ps` shows the full argv including any leading env assignments
/// some launchers prepend). We look for a `CLAUDE_CONFIG_DIR=` token for the
/// claude profile, and classify by the first non-`KEY=value` token (the
/// actual binary/CLI invocation).
fn classify_line(command: &str) -> Option<(Lane, Option<String>)> {
    let tokens: Vec<&str> = command.split_whitespace().collect();
    let mut claude_config_dir: Option<String> = None;
    let mut binary_index: Option<usize> = None;
    // macOS `ps eww` appends the environment AFTER the command arguments,
    // while some launchers put env assignments BEFORE the binary. Scan every
    // token for CLAUDE_CONFIG_DIR and take the first non-env token as binary.
    for (index, tok) in tokens.iter().enumerate() {
        if let Some(dir) = tok.strip_prefix("CLAUDE_CONFIG_DIR=") {
            if claude_config_dir.is_none() {
                claude_config_dir = Some(dir.to_string());
            }
            continue;
        }
        if is_env_assignment(tok) {
            continue;
        }
        if binary_index.is_none() {
            binary_index = Some(index);
        }
    }

    let binary_index = binary_index?;
    let binary = tokens[binary_index];

    if binary.contains("/claude") || binary == "claude" {
        if let Some(dir) = claude_config_dir {
            let profile = basename(&dir);
            return Some((Lane::Claude { profile: Some(profile.clone()) }, Some(profile)));
        }
        // No CLAUDE_CONFIG_DIR: default profile, still a claude process.
        return Some((Lane::Claude { profile: None }, None));
    }

    if binary.contains("/codex") || binary == "codex" {
        // Require the `app-server` subcommand or bare codex CLI invocation.
        let is_app_server = tokens.get(binary_index + 1).copied() == Some("app-server");
        let has_no_args = tokens[binary_index + 1..]
            .iter()
            .all(|t| is_env_assignment(t) || t.starts_with("CLAUDE_CONFIG_DIR="));
        if is_app_server || has_no_args {
            return Some((Lane::Codex, None));
        }
        return None;
    }

    None
}

fn is_env_assignment(tok: &str) -> bool {
    match tok.find('=') {
        Some(eq_idx) => {
            let key = &tok[..eq_idx];
            !key.is_empty()
                && key
                    .chars()
                    .all(|c| c.is_ascii_uppercase() || c == '_' || c.is_ascii_digit())
        }
        None => false,
    }
}

fn basename(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string())
}

// ---------------------------------------------------------------------
// Transcript metadata scan
// ---------------------------------------------------------------------

/// Max bytes read from the head/tail of a transcript file to stay bounded.
const SCAN_CHUNK_BYTES: u64 = 128 * 1024;

/// Only surface sessions active within this window.
const RECENT_SESSION_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;

const MAX_SESSIONS_PER_LANE: usize = 5;

fn scan_transcripts(now: i64) -> Vec<ExternalSession> {
    let mut sessions = Vec::new();
    sessions.extend(scan_claude_profiles(now));
    sessions.extend(scan_codex_sessions(now));

    // Cap at MAX_SESSIONS_PER_LANE per lane, newest first.
    let mut by_lane: HashMap<String, Vec<ExternalSession>> = HashMap::new();
    for s in sessions {
        let lane = CollectorOutputLaneKey::for_session(&s);
        by_lane.entry(lane).or_default().push(s);
    }
    let mut out = Vec::new();
    for (_, mut v) in by_lane {
        v.sort_by(|a, b| b.last_activity_at.cmp(&a.last_activity_at));
        v.truncate(MAX_SESSIONS_PER_LANE);
        out.extend(v);
    }
    out.sort_by(|a, b| b.last_activity_at.cmp(&a.last_activity_at));
    out
}

struct CollectorOutputLaneKey;
impl CollectorOutputLaneKey {
    fn for_session(s: &ExternalSession) -> String {
        match s.provider.as_str() {
            "codex" => "codex".to_string(),
            _ => format!("claude-{}", s.profile.clone().unwrap_or_default()),
        }
    }
}

fn scan_claude_profiles(now: i64) -> Vec<ExternalSession> {
    let mut out = Vec::new();
    let profiles_root = expand_tilde("~/.claude-profiles");
    if let Ok(entries) = std::fs::read_dir(&profiles_root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let profile = entry.file_name().to_string_lossy().to_string();
            let projects_dir = path.join("projects");
            if let Some(newest) = newest_jsonl(&projects_dir) {
                if let Some(session) = parse_transcript(&newest, "claude", Some(profile), now) {
                    out.push(session);
                }
            }
        }
    }

    // Default (non-profiled) claude profile.
    let default_projects = expand_tilde("~/.claude/projects");
    if let Some(newest) = newest_jsonl(&default_projects) {
        if let Some(session) = parse_transcript(&newest, "claude", None, now) {
            out.push(session);
        }
    }

    out
}

fn scan_codex_sessions(now: i64) -> Vec<ExternalSession> {
    let mut out = Vec::new();
    let sessions_dir = expand_tilde("~/.codex/sessions");
    if let Some(newest) = newest_jsonl(&sessions_dir) {
        if let Some(session) = parse_transcript(&newest, "codex", None, now) {
            out.push(session);
        }
    }
    out
}

/// Recursively find the newest-by-mtime `.jsonl` file under `root` (bounded
/// depth to avoid pathological scans). Returns `None` on any IO error.
fn newest_jsonl(root: &Path) -> Option<PathBuf> {
    let mut best: Option<(SystemTime, PathBuf)> = None;
    walk_jsonl(root, 0, &mut best);
    best.map(|(_, p)| p)
}

fn walk_jsonl(dir: &Path, depth: u32, best: &mut Option<(SystemTime, PathBuf)>) {
    if depth > 6 {
        return;
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let file_type = match entry.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        if file_type.is_dir() {
            walk_jsonl(&path, depth + 1, best);
        } else if file_type.is_file() && path.extension().map(|e| e == "jsonl").unwrap_or(false) {
            if let Ok(meta) = entry.metadata() {
                if let Ok(mtime) = meta.modified() {
                    let better = match best {
                        Some((best_mtime, _)) => mtime > *best_mtime,
                        None => true,
                    };
                    if better {
                        *best = Some((mtime, path.clone()));
                    }
                }
            }
        }
    }
}

/// Best-effort parse of a transcript file's head/tail for metadata.
/// Never exposes full content; only extracts sessionId, model, a short
/// taskTitle, and timestamps.
fn parse_transcript(
    path: &Path,
    provider: &str,
    profile: Option<String>,
    now: i64,
) -> Option<ExternalSession> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(now);

    if now - mtime_ms > RECENT_SESSION_WINDOW_MS {
        return None;
    }

    let (head, tail) = read_bounded(path, meta.len())?;

    let session_id = extract_session_id(&head, path);
    let model = extract_last_model(&tail).or_else(|| extract_last_model(&head));
    let task_title = extract_first_user_text(&head);
    let started_at = extract_first_timestamp(&head);

    Some(ExternalSession {
        id: session_id,
        provider: provider.to_string(),
        profile,
        path: path.to_string_lossy().to_string(),
        model,
        task_title,
        started_at,
        last_activity_at: mtime_ms,
        elapsed_ms: started_at.map(|s| (mtime_ms - s).max(0)),
        active: now - mtime_ms <= 60_000,
    })
}

/// Read up to `SCAN_CHUNK_BYTES` from the start and end of a file.
/// Returns (head, tail) as UTF-8-lossy strings; tail is empty when the file
/// is small enough that head already covers it.
fn read_bounded(path: &Path, len: u64) -> Option<(String, String)> {
    use std::io::{Read, Seek, SeekFrom};

    let mut file = std::fs::File::open(path).ok()?;
    let mut head_buf = Vec::new();
    (&mut file)
        .take(SCAN_CHUNK_BYTES)
        .read_to_end(&mut head_buf)
        .ok()?;
    let head = String::from_utf8_lossy(&head_buf).to_string();

    let tail = if len > SCAN_CHUNK_BYTES * 2 {
        let mut file = std::fs::File::open(path).ok()?;
        file.seek(SeekFrom::End(-(SCAN_CHUNK_BYTES as i64))).ok()?;
        let mut tail_buf = Vec::new();
        file.read_to_end(&mut tail_buf).ok()?;
        String::from_utf8_lossy(&tail_buf).to_string()
    } else {
        String::new()
    };

    Some((head, tail))
}

fn extract_session_id(head: &str, path: &Path) -> String {
    for line in head.lines() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            for key in ["sessionId", "session_id", "id"] {
                if let Some(s) = v.get(key).and_then(|x| x.as_str()) {
                    return s.to_string();
                }
            }
        }
    }
    path.file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "unknown".to_string())
}

fn extract_last_model(text: &str) -> Option<Model> {
    let mut found: Option<Model> = None;
    for line in text.lines() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            if let Some(m) = extract_model_from_value(&v) {
                found = Some(m);
            }
        }
    }
    found
}

fn extract_model_from_value(v: &serde_json::Value) -> Option<Model> {
    // Accept a few common shapes: {"model": "..."},
    // {"model": {"provider": "...", "model": "..."}}, {"message": {"model": "..."}}
    if let Some(model_val) = v.get("model") {
        if let Some(s) = model_val.as_str() {
            return Some(Model {
                provider: "unknown".to_string(),
                model: s.to_string(),
                reasoning_effort: None,
            });
        }
        if let Some(obj) = model_val.as_object() {
            let provider = obj
                .get("provider")
                .and_then(|p| p.as_str())
                .unwrap_or("unknown")
                .to_string();
            let model = obj.get("model").and_then(|m| m.as_str())?.to_string();
            return Some(Model {
                provider,
                model,
                reasoning_effort: obj
                    .get("reasoningEffort")
                    .and_then(|r| r.as_str())
                    .map(|s| s.to_string()),
            });
        }
    }
    if let Some(message) = v.get("message") {
        return extract_model_from_value(message);
    }
    None
}

fn extract_first_user_text(head: &str) -> Option<String> {
    for line in head.lines() {
        let v: serde_json::Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let role = v
            .get("role")
            .and_then(|r| r.as_str())
            .or_else(|| v.get("type").and_then(|t| t.as_str()))
            .or_else(|| {
                v.get("message")
                    .and_then(|m| m.get("role"))
                    .and_then(|r| r.as_str())
            });
        if role != Some("user") {
            continue;
        }
        if let Some(text) = extract_text_content(&v) {
            if let Some(cleaned) = strip_system_reminders(&text) {
                return Some(truncate_single_line(&cleaned, 120));
            }
        }
    }
    None
}

/// Remove `<system-reminder>...</system-reminder>` blocks from a user
/// message; returns None when nothing human-authored remains.
fn strip_system_reminders(text: &str) -> Option<String> {
    const OPEN: &str = "<system-reminder>";
    const CLOSE: &str = "</system-reminder>";
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find(OPEN) {
        out.push_str(&rest[..start]);
        match rest[start..].find(CLOSE) {
            Some(end) => rest = &rest[start + end + CLOSE.len()..],
            None => {
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    let trimmed = out.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn extract_text_content(v: &serde_json::Value) -> Option<String> {
    if let Some(s) = v.get("content").and_then(|c| c.as_str()) {
        return Some(s.to_string());
    }
    if let Some(arr) = v.get("content").and_then(|c| c.as_array()) {
        for item in arr {
            if let Some(s) = item.get("text").and_then(|t| t.as_str()) {
                return Some(s.to_string());
            }
        }
    }
    if let Some(message) = v.get("message") {
        return extract_text_content(message);
    }
    if let Some(s) = v.get("text").and_then(|t| t.as_str()) {
        return Some(s.to_string());
    }
    None
}

fn truncate_single_line(s: &str, max: usize) -> String {
    let single: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if single.chars().count() <= max {
        single
    } else {
        single.chars().take(max).collect()
    }
}

fn extract_first_timestamp(head: &str) -> Option<i64> {
    for line in head.lines() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            for key in ["timestamp", "ts", "createdAt", "created_at"] {
                if let Some(n) = v.get(key).and_then(|x| x.as_i64()) {
                    return Some(n);
                }
                if let Some(s) = v.get(key).and_then(|x| x.as_str()) {
                    if let Ok(n) = s.parse::<i64>() {
                        return Some(n);
                    }
                    // RFC3339-ish strings are not parsed (avoid pulling in
                    // a datetime crate); skip rather than guess.
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_claude_line_with_env_prefix() {
        let line = "12345     1   01:02:03 CLAUDE_CONFIG_DIR=/Users/example/.claude-profiles/work /Users/example/.bun/bin/claude --some-flag";
        let parsed = parse_ps_line(line).unwrap();
        assert_eq!(parsed.pid, 12345);
        assert_eq!(parsed.ppid, 1);
        assert_eq!(parsed.etime_secs, 3723);

        let (lane, profile) = classify_line(&parsed.command).unwrap();
        assert_eq!(lane, Lane::Claude { profile: Some("work".to_string()) });
        assert_eq!(profile, Some("work".to_string()));
    }

    #[test]
    fn parses_claude_agent_sdk_path() {
        let line = "222   1    5:10 CLAUDE_CONFIG_DIR=/Users/example/.claude-profiles/demo /Users/example/node_modules/@anthropic-ai/claude-agent-sdk/bin/claude";
        let parsed = parse_ps_line(line).unwrap();
        let (lane, profile) = classify_line(&parsed.command).unwrap();
        assert_eq!(lane, Lane::Claude { profile: Some("demo".to_string()) });
        assert_eq!(profile, Some("demo".to_string()));
    }

    #[test]
    fn parses_macos_ps_eww_env_after_command() {
        // Real macOS `ps eww -axo pid=,ppid=,etime=,command=` shape: the
        // environment is appended after the command and its arguments.
        let line = "2079 71056 13:38 /Users/example/.dsh/profiles/desktop/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude --output-format stream-json --no-session-persistence OSLogRateLimit=64 PATH=/opt/homebrew/bin:/usr/bin ELECTRON_RUN_AS_NODE=1 CLAUDE_CONFIG_DIR=/Users/example/.claude-profiles/work CLAUDE_CODE_ENTRYPOINT=sdk-ts";
        let parsed = parse_ps_line(line).unwrap();
        let (lane, profile) = classify_line(&parsed.command).unwrap();
        assert_eq!(lane, Lane::Claude { profile: Some("work".to_string()) });
        assert_eq!(profile, Some("work".to_string()));
    }

    #[test]
    fn strips_system_reminder_from_user_title() {
        let reminder = "<system-reminder> The user started this session without choosing a project folder. </system-reminder>\nFix the collector profile parsing";
        assert_eq!(
            strip_system_reminders(reminder).as_deref(),
            Some("Fix the collector profile parsing")
        );
        assert_eq!(
            strip_system_reminders("<system-reminder>only system text</system-reminder>"),
            None
        );
    }

    #[test]
    fn ignores_mcp_helper_children() {
        let line = "333   222    0:05 node /Users/example/.bun/install/global/node_modules/gitea-mcp/dist/index.js";
        assert!(is_ignored(&parse_ps_line(line).unwrap().command));
    }

    #[test]
    fn ignores_figcraft_cli_children() {
        let line = "334   222    0:05 /usr/local/bin/figcraft-cli --serve";
        assert!(is_ignored(&parse_ps_line(line).unwrap().command));
    }

    #[test]
    fn parses_codex_app_server() {
        let line = "444   1 1-02:03:04 /Users/example/.cargo/bin/codex app-server --port 1234";
        let parsed = parse_ps_line(line).unwrap();
        // 1 day, 2h, 3m, 4s
        assert_eq!(parsed.etime_secs, ((1 * 24 + 2) * 60 + 3) * 60 + 4);
        let (lane, _) = classify_line(&parsed.command).unwrap();
        assert_eq!(lane, Lane::Codex);
    }

    #[test]
    fn parses_bare_codex_cli() {
        let line = "445   1    0:30 /opt/homebrew/bin/codex";
        let parsed = parse_ps_line(line).unwrap();
        let (lane, _) = classify_line(&parsed.command).unwrap();
        assert_eq!(lane, Lane::Codex);
    }

    #[test]
    fn claude_without_config_dir_still_classified_without_profile() {
        let line = "500   1    0:12 /opt/homebrew/bin/claude";
        let parsed = parse_ps_line(line).unwrap();
        let (lane, profile) = classify_line(&parsed.command).unwrap();
        assert_eq!(lane, Lane::Claude { profile: None });
        assert_eq!(profile, None);
    }

    #[test]
    fn unrelated_process_is_not_classified() {
        let line = "600   1    0:12 /usr/bin/top";
        let parsed = parse_ps_line(line).unwrap();
        assert!(classify_line(&parsed.command).is_none());
    }

    #[test]
    fn parse_etime_handles_mm_ss() {
        assert_eq!(parse_etime("05:30"), Some(330));
    }

    #[test]
    fn parse_etime_handles_hh_mm_ss() {
        assert_eq!(parse_etime("01:02:03"), Some(3723));
    }

    #[test]
    fn parse_etime_handles_days() {
        assert_eq!(parse_etime("2-01:02:03"), Some(((2 * 24 + 1) * 60 + 2) * 60 + 3));
    }

    #[test]
    fn parse_etime_rejects_garbage() {
        assert_eq!(parse_etime("not-a-time"), None);
    }

    #[test]
    fn collect_never_panics_without_ps_access() {
        // Smoke test: collect() should run end-to-end on this machine.
        let out = collect(crate::bridge_reader::now_ms());
        // No assertion on contents (environment-dependent); just must not panic.
        let _ = out;
    }

    #[test]
    fn parses_claude_settings_model() {
        assert_eq!(
            parse_claude_model_json(r#"{"model":"opus[1m]"}"#).as_deref(),
            Some("opus[1m]")
        );
        assert_eq!(
            parse_claude_model_json(r#"{"env":{"ANTHROPIC_MODEL":"claude-sonnet-5"}}"#).as_deref(),
            Some("claude-sonnet-5")
        );
        assert_eq!(parse_claude_model_json("{}"), None);
    }

    #[test]
    fn parses_codex_config_model_only_from_top_level_model_key() {
        let text = "model = \"gpt-6.3-astra\"\nmodel_reasoning_effort = \"high\"\n";
        assert_eq!(parse_codex_model_toml(text).as_deref(), Some("gpt-6.3-astra"));
        assert_eq!(
            parse_codex_model_toml("model_reasoning_effort = \"high\"\n"),
            None
        );
    }

    #[test]
    fn codex_config_model_ignores_nested_profile_tables() {
        // A profile override (`[profiles.o3]`) must not be mistaken for the
        // top-level active `model`: with no top-level key, resolution should
        // fail (None) rather than leak the profile's own `model`.
        let text = "model_reasoning_effort = \"high\"\n\n[profiles.o3]\nmodel = \"o3\"\nmodel_provider = \"openai\"\n";
        assert_eq!(parse_codex_model_toml(text), None);

        // A genuine top-level `model` before any table header is still
        // honored even when profile tables follow it.
        let text_with_top_level = "model = \"gpt-6.3-astra\"\n\n[profiles.o3]\nmodel = \"o3\"\n";
        assert_eq!(
            parse_codex_model_toml(text_with_top_level).as_deref(),
            Some("gpt-6.3-astra")
        );
    }

    #[test]
    fn extracts_codex_model_from_rollout_payload() {
        let line = r#"{"timestamp":"t","ordinal":8,"type":"world_state","payload":{"state":{"model":{"model":"gpt-6.3-astra"},"collaboration_mode":{"model":"gpt-6.3-astra"}}}}"#;
        assert_eq!(
            extract_codex_model(line).as_deref(),
            Some("gpt-6.3-astra")
        );
        let meta = r#"{"type":"session_meta","payload":{"base_instructions":{"provenance":{"model":"gpt-6.3-astra"}}}}"#;
        assert_eq!(
            extract_codex_model(meta).as_deref(),
            Some("gpt-6.3-astra")
        );
        assert_eq!(extract_codex_model(r#"{"type":"other"}"#), None);
    }

    fn temp_root(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "agent-monitoring-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn write_settings(root: &Path, relative: &str, contents: &str) {
        let path = root.join(relative);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("create settings parent");
        }
        std::fs::write(path, contents).expect("write settings file");
    }

    fn model_name(model: Option<Model>) -> Option<String> {
        model.map(|m| m.model)
    }

    #[test]
    fn claude_model_precedence_project_over_profile_over_user() {
        let root = temp_root("claude-precedence");
        let profiles_root = root.join("profiles");
        let user_settings = root.join("user-settings.json");
        let repo = root.join("workspace/repo");
        let cwd = repo.join("src/deep");
        std::fs::create_dir_all(&cwd).expect("create cwd");

        write_settings(&root, "user-settings.json", r#"{"model":"user-model"}"#);
        write_settings(
            &profiles_root,
            "work/settings.json",
            r#"{"model":"profile-model"}"#,
        );
        write_settings(
            &repo,
            ".claude/settings.json",
            r#"{"model":"project-settings"}"#,
        );
        write_settings(
            &repo,
            ".claude/settings.local.json",
            r#"{"model":"project-local"}"#,
        );

        let resolve = |profile: Option<&str>| {
            resolve_claude_model_with_cwd(Some(&cwd), profile, &profiles_root, &user_settings)
        };

        let local = resolve(Some("work")).expect("project local model");
        assert_eq!(local.provider, "anthropic");
        assert_eq!(local.model, "project-local");
        assert_eq!(
            model_name(resolve(None)).as_deref(),
            Some("project-local")
        );

        std::fs::remove_file(repo.join(".claude/settings.local.json")).expect("remove local");
        assert_eq!(
            model_name(resolve(Some("work"))).as_deref(),
            Some("project-settings")
        );

        std::fs::remove_file(repo.join(".claude/settings.json")).expect("remove project");
        assert_eq!(
            model_name(resolve(Some("work"))).as_deref(),
            Some("profile-model")
        );
        assert_eq!(
            model_name(resolve(None)).as_deref(),
            Some("user-model")
        );

        std::fs::remove_file(profiles_root.join("work/settings.json")).expect("remove profile");
        assert_eq!(
            model_name(resolve(Some("work"))).as_deref(),
            Some("user-model")
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn claude_model_prefers_nearest_project_settings_and_env_model() {
        let root = temp_root("claude-nearest");
        let profiles_root = root.join("profiles");
        let user_settings = root.join("user-settings.json");
        write_settings(&root, "user-settings.json", r#"{"model":"user-model"}"#);
        let repo = root.join("repo");
        let nested = repo.join("packages/app");
        std::fs::create_dir_all(&nested).expect("create nested cwd");
        write_settings(
            &repo,
            ".claude/settings.local.json",
            r#"{"model":"parent-local"}"#,
        );
        write_settings(
            &nested,
            ".claude/settings.json",
            r#"{"env":{"ANTHROPIC_MODEL":"nested-env-model"}}"#,
        );

        let resolved =
            resolve_claude_model_with_cwd(Some(&nested), None, &profiles_root, &user_settings);
        assert_eq!(
            model_name(resolved).as_deref(),
            Some("nested-env-model")
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn claude_model_ignores_relative_cwd_and_falls_back() {
        let root = temp_root("claude-relative");
        let profiles_root = root.join("profiles");
        let user_settings = root.join("user-settings.json");
        write_settings(&root, "user-settings.json", r#"{"model":"user-model"}"#);
        write_settings(
            &profiles_root,
            "work/settings.json",
            r#"{"model":"profile-model"}"#,
        );

        let resolved = resolve_claude_model_with_cwd(
            Some(Path::new("relative/path")),
            Some("work"),
            &profiles_root,
            &user_settings,
        );
        assert_eq!(
            model_name(resolved).as_deref(),
            Some("profile-model")
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn parses_lsof_cwd_output_into_pid_map() {
        let raw = "p123\nfcwd\nn/Users/example/Workspaces/cma\np456\nfcwd\nn/tmp/project with space\np789\nfcwd\nn\nlsof: warning: something\n";
        let parsed = parse_lsof_cwd_output(raw);
        assert_eq!(
            parsed.get(&123).map(String::as_str),
            Some("/Users/example/Workspaces/cma")
        );
        assert_eq!(
            parsed.get(&456).map(String::as_str),
            Some("/tmp/project with space")
        );
        assert_eq!(parsed.get(&789), None);
        assert_eq!(parsed.len(), 2);
        assert!(parse_lsof_cwd_output("").is_empty());
    }
}
