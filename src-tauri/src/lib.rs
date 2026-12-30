//! Tauri 2 application entry point: wires the bridge reader, external
//! collector, aggregator, and settings store together behind the IPC
//! commands consumed by the Svelte UI (`docs/CONTRACT.md` §4).

mod aggregator;
mod bridge_reader;
mod collector;
pub mod control_client;
pub mod control_models;
mod models;
pub mod plugin_installer;
mod settings;

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::{AppHandle, Manager, State};

use control_client::ControlClient;
use control_models::{
    AddDefinitionInput, ChangeResult, ControlStatus, Definition, ModelSelection, SwitchOutcome,
};
use models::{Settings, Snapshot, WizardState};
use plugin_installer::{
    install_plugins, plugin_resource_root, read_install_status, PluginInstallResult,
    PluginInstallStatus,
};

/// Snapshot results are cheap to recompute but `ps` + transcript scanning
/// are not free; cache for a short window so a UI polling at a sub-second
/// interval (or several windows open at once) doesn't redo the work.
const SNAPSHOT_CACHE_MS: u128 = 1_000;
const CONTROL_STATUS_TIMEOUT: Duration = Duration::from_secs(2);
const LIST_DEFINITIONS_TIMEOUT: Duration = Duration::from_secs(5);
/// The bridge itself gives `selectChildModel` 10s; allow headroom over that.
const SELECT_CHILD_MODEL_TIMEOUT: Duration = Duration::from_secs(15);
const INTERRUPT_CHILD_TIMEOUT: Duration = Duration::from_secs(5);
/// Writing the override bundle plus `installBundle` (which may run pnpm) is
/// slower than a pure in-process action; the bridge's own file-lock timeout
/// is the long pole, so allow generous headroom.
const SET_DEFINITION_DEFAULT_MODEL_TIMEOUT: Duration = Duration::from_secs(30);
/// The task brief suggested 10s for the definition-mutation commands; raised
/// to 30s to match `SET_DEFINITION_DEFAULT_MODEL_TIMEOUT`: all of these run
/// through the bridge's `apply()` file lock plus `installBundle`/`removeBundle`
/// (which may run pnpm), so the same generous headroom applies.
const DEFINITION_MUTATION_TIMEOUT: Duration = Duration::from_secs(30);
/// A switch waits up to `graceMs` for the in-flight turn to reach a natural
/// boundary, then may hard-interrupt; the bridge bounds the grace itself, so
/// a generous fixed headroom over any sane grace keeps the command terminal.
const SWITCH_EXTERNAL_MODEL_TIMEOUT: Duration = Duration::from_secs(60);
const LIST_EXTERNAL_CONTINUABLE_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_DSH_APP_BUNDLE: &str = "/Applications/DeepSeek Harness.app";
const DEFAULT_DSH_PROFILE: &str = "desktop";

struct SnapshotCache {
    computed_at: Option<Instant>,
    snapshot: Option<Snapshot>,
}

pub struct AppState {
    settings_path: PathBuf,
    settings: Mutex<Settings>,
    cache: Mutex<SnapshotCache>,
    control_client: Mutex<ControlClient>,
}

#[tauri::command]
fn get_snapshot(state: State<AppState>) -> Snapshot {
    if let Some(cached) = cached_snapshot(&state) {
        return cached;
    }

    let settings = state.settings.lock().unwrap().clone();
    let now = bridge_reader::now_ms();
    let state_path = bridge_reader::expand_tilde(&settings.dsh_state_path);
    let bridge_read = bridge_reader::read_bridge_state(&state_path, now);
    let collector_output = collector::collect(now);
    let snapshot = aggregator::build_snapshot(
        now,
        bridge_read.state.as_ref(),
        bridge_read.online,
        &collector_output,
        &settings,
    );

    let mut cache = state.cache.lock().unwrap();
    cache.computed_at = Some(Instant::now());
    cache.snapshot = Some(snapshot.clone());

    snapshot
}

fn cached_snapshot(state: &State<AppState>) -> Option<Snapshot> {
    let cache = state.cache.lock().unwrap();
    let computed_at = cache.computed_at?;
    let snapshot = cache.snapshot.as_ref()?;
    if computed_at.elapsed().as_millis() < SNAPSHOT_CACHE_MS {
        Some(snapshot.clone())
    } else {
        None
    }
}

#[tauri::command]
fn get_settings(state: State<AppState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
fn update_settings(state: State<AppState>, patch: serde_json::Value) -> Settings {
    let mut guard = state.settings.lock().unwrap();
    let next = settings::apply_patch(&guard, &patch);
    let state_dir_changed = next.dsh_state_path != guard.dsh_state_path;
    *guard = next.clone();
    // Persisting is best-effort: a write failure (e.g. read-only disk)
    // must not break the in-memory settings update or panic the command.
    let _ = settings::save_settings(&state.settings_path, &guard);
    drop(guard);
    if state_dir_changed {
        let mut client = state
            .control_client
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *client = ControlClient::new(control_state_dir(&next));
    }
    invalidate_cache(&state);
    next
}

fn control_state_dir(settings: &Settings) -> PathBuf {
    let state_path = bridge_reader::expand_tilde(&settings.dsh_state_path);
    state_path
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or(state_path)
}

fn current_control_client(state: &State<AppState>) -> ControlClient {
    state
        .control_client
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

#[tauri::command]
fn get_control_status(state: State<AppState>) -> ControlStatus {
    let client = current_control_client(&state);
    match client.call("ping", json!({}), CONTROL_STATUS_TIMEOUT) {
        Ok(_) => ControlStatus {
            available: true,
            reason: None,
        },
        Err(err) => ControlStatus {
            available: false,
            reason: Some(err.to_string()),
        },
    }
}

#[tauri::command]
fn list_subagent_definitions(state: State<AppState>) -> Result<Vec<Definition>, String> {
    let client = current_control_client(&state);
    let result = client
        .call("listDefinitions", json!({}), LIST_DEFINITIONS_TIMEOUT)
        .map_err(|err| err.to_string())?;
    serde_json::from_value::<Vec<Definition>>(result)
        .map_err(|err| format!("invalid listDefinitions response: {err}"))
}

/// Command body for `select_child_model`, split out so the exact `CODE:
/// message` error surface (spec §12.2) is testable without a Tauri runtime.
pub fn select_child_model_impl(
    client: &ControlClient,
    child_session_id: &str,
    provider: &str,
    model: &str,
    reasoning_effort: Option<&str>,
) -> Result<ModelSelection, String> {
    let mut params = json!({
        "childSessionId": child_session_id,
        "provider": provider,
        "model": model,
    });
    if let Some(effort) = reasoning_effort {
        params["reasoningEffort"] = json!(effort);
    }
    let result = client
        .call(
            "selectChildModel",
            params,
            SELECT_CHILD_MODEL_TIMEOUT,
        )
        .map_err(|err| err.to_string())?;
    let selected = result
        .get("selected")
        .ok_or_else(|| "invalid selectChildModel response: missing selected".to_string())?;
    serde_json::from_value::<ModelSelection>(selected.clone())
        .map_err(|err| format!("invalid selectChildModel response: {err}"))
}

/// Command body for `interrupt_child`; same `CODE: message` convention.
pub fn interrupt_child_impl(client: &ControlClient, child_session_id: &str) -> Result<(), String> {
    client
        .call(
            "interruptChild",
            json!({"childSessionId": child_session_id}),
            INTERRUPT_CHILD_TIMEOUT,
        )
        .map(|_| ())
        .map_err(|err| err.to_string())
}

#[tauri::command]
fn select_child_model(
    state: State<AppState>,
    child_session_id: String,
    provider: String,
    model: String,
    reasoning_effort: Option<String>,
) -> Result<ModelSelection, String> {
    let client = current_control_client(&state);
    select_child_model_impl(
        &client,
        &child_session_id,
        &provider,
        &model,
        reasoning_effort.as_deref(),
    )
}

#[tauri::command]
fn interrupt_child(state: State<AppState>, child_session_id: String) -> Result<(), String> {
    let client = current_control_client(&state);
    interrupt_child_impl(&client, &child_session_id)
}

/// Command body for `set_definition_default_model`; same `CODE: message`
/// convention as the other control commands.
pub fn set_definition_default_model_impl(
    client: &ControlClient,
    target_id: &str,
    provider: &str,
    model: &str,
    reasoning_effort: Option<&str>,
) -> Result<ChangeResult, String> {
    let mut params = json!({
        "targetId": target_id,
        "provider": provider,
        "model": model,
    });
    if let Some(effort) = reasoning_effort {
        params["reasoningEffort"] = json!(effort);
    }
    let result = client
        .call(
            "setDefinitionDefaultModel",
            params,
            SET_DEFINITION_DEFAULT_MODEL_TIMEOUT,
        )
        .map_err(|err| err.to_string())?;
    serde_json::from_value::<ChangeResult>(result)
        .map_err(|err| format!("invalid setDefinitionDefaultModel response: {err}"))
}

#[tauri::command]
fn set_definition_default_model(
    state: State<AppState>,
    target_id: String,
    provider: String,
    model: String,
    reasoning_effort: Option<String>,
) -> Result<ChangeResult, String> {
    let client = current_control_client(&state);
    set_definition_default_model_impl(
        &client,
        &target_id,
        &provider,
        &model,
        reasoning_effort.as_deref(),
    )
}

/// Command body for `add_subagent_definition`; same `CODE: message`
/// convention as the other control commands.
pub fn add_subagent_definition_impl(
    client: &ControlClient,
    input: AddDefinitionInput,
) -> Result<ChangeResult, String> {
    let params =
        serde_json::to_value(&input).map_err(|err| format!("invalid addDefinition input: {err}"))?;
    let result = client
        .call("addDefinition", params, DEFINITION_MUTATION_TIMEOUT)
        .map_err(|err| err.to_string())?;
    serde_json::from_value::<ChangeResult>(result)
        .map_err(|err| format!("invalid addDefinition response: {err}"))
}

/// Command body for `remove_subagent_definition`; same `CODE: message`
/// convention as the other control commands.
pub fn remove_subagent_definition_impl(
    client: &ControlClient,
    bundle_name: &str,
) -> Result<ChangeResult, String> {
    let result = client
        .call(
            "removeDefinition",
            json!({ "bundleName": bundle_name }),
            DEFINITION_MUTATION_TIMEOUT,
        )
        .map_err(|err| err.to_string())?;
    serde_json::from_value::<ChangeResult>(result)
        .map_err(|err| format!("invalid removeDefinition response: {err}"))
}

/// Command body for `set_definition_enabled`; same `CODE: message`
/// convention as the other control commands. The bridge requires exactly one
/// of `entryId` / `bundleName`; both-absent stays legal here so the bridge's
/// own `INVALID_INPUT` rejection surfaces to the UI unchanged.
pub fn set_definition_enabled_impl(
    client: &ControlClient,
    entry_id: Option<&str>,
    bundle_name: Option<&str>,
    enabled: bool,
) -> Result<ChangeResult, String> {
    let mut params = serde_json::Map::new();
    if let Some(entry_id) = entry_id {
        params.insert("entryId".to_string(), json!(entry_id));
    }
    if let Some(bundle_name) = bundle_name {
        params.insert("bundleName".to_string(), json!(bundle_name));
    }
    params.insert("enabled".to_string(), json!(enabled));
    let result = client
        .call(
            "setDefinitionEnabled",
            serde_json::Value::Object(params),
            DEFINITION_MUTATION_TIMEOUT,
        )
        .map_err(|err| err.to_string())?;
    serde_json::from_value::<ChangeResult>(result)
        .map_err(|err| format!("invalid setDefinitionEnabled response: {err}"))
}

#[tauri::command]
fn add_subagent_definition(
    state: State<AppState>,
    input: AddDefinitionInput,
) -> Result<ChangeResult, String> {
    let client = current_control_client(&state);
    add_subagent_definition_impl(&client, input)
}

#[tauri::command]
fn remove_subagent_definition(
    state: State<AppState>,
    bundle_name: String,
) -> Result<ChangeResult, String> {
    let client = current_control_client(&state);
    remove_subagent_definition_impl(&client, &bundle_name)
}

#[tauri::command]
fn set_definition_enabled(
    state: State<AppState>,
    entry_id: Option<String>,
    bundle_name: Option<String>,
    enabled: bool,
) -> Result<ChangeResult, String> {
    let client = current_control_client(&state);
    set_definition_enabled_impl(&client, entry_id.as_deref(), bundle_name.as_deref(), enabled)
}

/// Command body for `switch_external_model` (spec §10.4); same `CODE:
/// message` convention as the other control commands. The bridge delegates to
/// whichever continuable provider owns `runId`; the terminal
/// `SwitchOutcome` (with its honest `detail` for a hard-stop) passes through
/// unchanged. `grace_ms` is absent from the wire when unset so the bridge
/// applies its own default grace.
pub fn switch_external_model_impl(
    client: &ControlClient,
    run_id: &str,
    provider: &str,
    model: &str,
    grace_ms: Option<u64>,
) -> Result<SwitchOutcome, String> {
    let mut params = json!({
        "runId": run_id,
        "provider": provider,
        "model": model,
    });
    if let Some(grace_ms) = grace_ms {
        params["graceMs"] = json!(grace_ms);
    }
    let result = client
        .call(
            "externalModelSwitch",
            params,
            SWITCH_EXTERNAL_MODEL_TIMEOUT,
        )
        .map_err(|err| err.to_string())?;
    serde_json::from_value::<SwitchOutcome>(result)
        .map_err(|err| format!("invalid externalModelSwitch response: {err}"))
}

#[tauri::command]
fn switch_external_model(
    state: State<AppState>,
    run_id: String,
    provider: String,
    model: String,
    grace_ms: Option<u64>,
) -> Result<SwitchOutcome, String> {
    let client = current_control_client(&state);
    switch_external_model_impl(&client, &run_id, &provider, &model, grace_ms)
}

pub fn list_external_continuable_impl(client: &ControlClient) -> Result<Vec<String>, String> {
    let result = client
        .call("listExternalContinuable", json!({}), LIST_EXTERNAL_CONTINUABLE_TIMEOUT)
        .map_err(|err| err.to_string())?;
    serde_json::from_value::<Vec<String>>(result)
        .map_err(|err| format!("invalid listExternalContinuable response: {err}"))
}

#[tauri::command]
fn list_external_continuable(state: State<AppState>) -> Result<Vec<String>, String> {
    let client = current_control_client(&state);
    list_external_continuable_impl(&client)
}

fn invalidate_cache(state: &State<AppState>) {
    let mut cache = state.cache.lock().unwrap();
    cache.computed_at = None;
    cache.snapshot = None;
}

#[tauri::command]
fn get_wizard_state(state: State<AppState>) -> WizardState {
    let settings = state.settings.lock().unwrap().clone();
    let now = bridge_reader::now_ms();
    let state_path = bridge_reader::expand_tilde(&settings.dsh_state_path);
    let bridge_read = bridge_reader::read_bridge_state(&state_path, now);
    let dsh_pid = detect_dsh_desktop_pid();

    WizardState {
        dsh_process_running: dsh_pid.is_some(),
        dsh_pid,
        bridge_state_file: state_path.to_string_lossy().to_string(),
        bridge_file_exists: state_path.exists(),
        bridge_online: bridge_read.online,
        heartbeat_age_ms: bridge_read.heartbeat_age_ms,
        dsh_version: bridge_read
            .state
            .as_ref()
            .and_then(|s| s.dsh_version.clone()),
        lanes_visible: bridge_read
            .state
            .as_ref()
            .map(|s| s.lanes.len() as i64)
            .unwrap_or(0),
        has_completed_wizard: settings.wizard_completed,
    }
}

/// Look for the DSH Desktop main process (not a Helper subprocess) via `ps`.
/// Returns `None` on any failure; never panics.
fn detect_dsh_desktop_pid() -> Option<i64> {
    const MAIN_PROCESS_MARKER: &str = "DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness";

    let output = std::process::Command::new("ps")
        .args(["axo", "pid=,command="])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        let trimmed = line.trim_start();
        let Some(ws_idx) = trimmed.find(char::is_whitespace) else {
            continue;
        };
        let (pid_str, rest) = trimmed.split_at(ws_idx);
        let command = rest.trim_start();
        if command.contains(MAIN_PROCESS_MARKER) && !command.contains("Helper") {
            if let Ok(pid) = pid_str.parse::<i64>() {
                return Some(pid);
            }
        }
    }
    None
}

#[tauri::command]
fn complete_wizard(state: State<AppState>, mode: String) -> Result<Settings, String> {
    if mode != "connected" && mode != "external-only" {
        return Err(format!("invalid wizard mode: {mode}"));
    }
    let mut guard = state.settings.lock().unwrap();
    guard.wizard_completed = true;
    let next = guard.clone();
    let _ = settings::save_settings(&state.settings_path, &guard);
    drop(guard);
    invalidate_cache(&state);
    Ok(next)
}

#[tauri::command]
fn open_state_dir(state: State<AppState>) -> Result<(), String> {
    let settings = state.settings.lock().unwrap().clone();
    let state_path = bridge_reader::expand_tilde(&settings.dsh_state_path);
    let dir = state_path
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or(state_path);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::process::Command::new("open")
        .arg(&dir)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DshPaths {
    pub dsh_cli: PathBuf,
    pub dsh_node: PathBuf,
}

/// Resolve the DSH Desktop executable and runtime root inside a macOS `.app`.
///
/// In a packaged app `app.asar` is a single archive file; `app.asar/dsh` is a
/// virtual path that Electron's fs layer resolves, so it must not be required
/// to be a directory on disk.
pub fn resolve_dsh_paths(app_bundle: &Path) -> Result<DshPaths, String> {
    if !app_bundle.is_dir() {
        return Err(format!(
            "DSH_NOT_FOUND: DSH app bundle not found at {}",
            app_bundle.display()
        ));
    }
    let dsh_cli = app_bundle.join("Contents/MacOS/DeepSeek Harness");
    if !dsh_cli.is_file() {
        return Err(format!(
            "DSH_NOT_FOUND: DSH executable not found: {}",
            dsh_cli.display()
        ));
    }
    let resources_dir = app_bundle.join("Contents/Resources");
    let dsh_node = resources_dir.join("app.asar/dsh");
    let asar_path = resources_dir.join("app.asar");
    if !dsh_node.is_dir() && !asar_path.is_file() {
        return Err(format!(
            "DSH_NOT_FOUND: DSH runtime not found under {}",
            resources_dir.display()
        ));
    }
    Ok(DshPaths { dsh_cli, dsh_node })
}

pub fn profile_name_from_env(raw: Option<&str>) -> String {
    raw.map(str::trim)
        .filter(|name| {
            !name.is_empty()
                && *name != "."
                && *name != ".."
                && !name.contains(['/', '\\'])
        })
        .unwrap_or(DEFAULT_DSH_PROFILE)
        .to_string()
}

pub fn staging_root_for_home(home: &Path) -> PathBuf {
    home.join(".dsh/agent-monitor/plugins")
}

pub fn profile_dir_for_home(home: &Path, profile: &str) -> PathBuf {
    home.join(".dsh/profiles").join(profile)
}

fn home_dir() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| "HOME_NOT_FOUND: cannot resolve home directory".to_string())
}

fn current_profile_name() -> String {
    profile_name_from_env(std::env::var("DSH_PROFILE").ok().as_deref())
}

/// Testable body of `get_plugin_install_status`.
pub fn get_plugin_install_status_impl(
    resource_dir: &Path,
    staging_root: &Path,
    bundled_version: &str,
) -> PluginInstallStatus {
    read_install_status(
        &plugin_resource_root(resource_dir),
        staging_root,
        bundled_version,
    )
}

/// Testable body of `install_dsh_plugins`.
pub fn install_dsh_plugins_impl(
    resource_dir: &Path,
    staging_root: &Path,
    profile_dir: &Path,
    version: &str,
    dsh_cli: &Path,
    dsh_node: &Path,
) -> Result<PluginInstallResult, String> {
    install_plugins(
        &plugin_resource_root(resource_dir),
        staging_root,
        profile_dir,
        version,
        dsh_cli,
        dsh_node,
    )
}

#[tauri::command]
fn get_plugin_install_status(app: AppHandle) -> PluginInstallStatus {
    let resource_dir = app
        .path()
        .resource_dir()
        .unwrap_or_else(|_| PathBuf::from("/nonexistent/agent-monitoring/resources"));
    let staging_root = home_dir()
        .map(|home| staging_root_for_home(&home))
        .unwrap_or_else(|_| PathBuf::from("/nonexistent/agent-monitoring/staging"));
    get_plugin_install_status_impl(&resource_dir, &staging_root, env!("CARGO_PKG_VERSION"))
}

#[tauri::command]
fn install_dsh_plugins(app: AppHandle) -> Result<PluginInstallResult, String> {
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|err| format!("RESOURCES_MISSING: resource dir unavailable: {err}"))?;
    let home = home_dir()?;
    let staging_root = staging_root_for_home(&home);
    let profile_dir = profile_dir_for_home(&home, &current_profile_name());
    let dsh_paths = resolve_dsh_paths(Path::new(DEFAULT_DSH_APP_BUNDLE))?;
    install_dsh_plugins_impl(
        &resource_dir,
        &staging_root,
        &profile_dir,
        env!("CARGO_PKG_VERSION"),
        &dsh_paths.dsh_cli,
        &dsh_paths.dsh_node,
    )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let config_dir = app
                .path()
                .app_config_dir()
                .unwrap_or_else(|_| PathBuf::from("."));
            if let Err(err) = std::fs::create_dir_all(&config_dir) {
                eprintln!("agent-monitoring: failed to create config dir: {err}");
            }
            let settings_path = config_dir.join("settings.json");
            let settings = settings::load_settings(&settings_path);
            let control_dir = control_state_dir(&settings);
            app.manage(AppState {
                settings_path,
                settings: Mutex::new(settings),
                cache: Mutex::new(SnapshotCache {
                    computed_at: None,
                    snapshot: None,
                }),
                control_client: Mutex::new(ControlClient::new(control_dir)),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_snapshot,
            get_settings,
            update_settings,
            get_wizard_state,
            complete_wizard,
            open_state_dir,
            get_control_status,
            list_subagent_definitions,
            select_child_model,
            interrupt_child,
            set_definition_default_model,
            add_subagent_definition,
            remove_subagent_definition,
            set_definition_enabled,
            switch_external_model,
            list_external_continuable,
            get_plugin_install_status,
            install_dsh_plugins,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
