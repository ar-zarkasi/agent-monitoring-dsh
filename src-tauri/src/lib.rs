//! Tauri 2 application entry point: wires the bridge reader, external
//! collector, aggregator, and settings store together behind the IPC
//! commands consumed by the Svelte UI (`docs/CONTRACT.md` §4).

mod aggregator;
mod bridge_reader;
mod collector;
mod models;
mod settings;

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Instant;

use tauri::{Manager, State};

use models::{Settings, Snapshot, WizardState};

/// Snapshot results are cheap to recompute but `ps` + transcript scanning
/// are not free; cache for a short window so a UI polling at a sub-second
/// interval (or several windows open at once) doesn't redo the work.
const SNAPSHOT_CACHE_MS: u128 = 1_000;

struct SnapshotCache {
    computed_at: Option<Instant>,
    snapshot: Option<Snapshot>,
}

pub struct AppState {
    settings_path: PathBuf,
    settings: Mutex<Settings>,
    cache: Mutex<SnapshotCache>,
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
    *guard = next.clone();
    // Persisting is best-effort: a write failure (e.g. read-only disk)
    // must not break the in-memory settings update or panic the command.
    let _ = settings::save_settings(&state.settings_path, &guard);
    invalidate_cache(&state);
    next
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
            app.manage(AppState {
                settings_path,
                settings: Mutex::new(settings),
                cache: Mutex::new(SnapshotCache {
                    computed_at: None,
                    snapshot: None,
                }),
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
