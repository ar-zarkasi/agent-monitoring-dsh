//! Settings load/save (`docs/CONTRACT.md` §3): JSON file in the Tauri app
//! config dir, validated ranges, atomic writes, partial-patch updates.

use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::models::Settings;

pub const ERROR_WINDOW_MIN_MS: u64 = 10_000;
pub const ERROR_WINDOW_MAX_MS: u64 = 86_400_000;
pub const REFRESH_INTERVAL_MIN_MS: u64 = 500;
pub const REFRESH_INTERVAL_MAX_MS: u64 = 10_000;

const VALID_THEMES: &[&str] = &["system", "dark", "light"];

/// Load settings from `path`. Missing file or invalid JSON falls back to
/// `Settings::default()` (never errors out a caller).
pub fn load_settings(path: &Path) -> Settings {
    match std::fs::read(path) {
        Ok(bytes) => match serde_json::from_slice::<Settings>(&bytes) {
            Ok(mut s) => {
                migrate(&mut s);
                clamp(&mut s);
                s
            }
            Err(_) => Settings::default(),
        },
        Err(_) => Settings::default(),
    }
}

/// Schema migrations for persisted settings.
///
/// v1 -> v2: Fork and Subagent lanes become hidden by default. Existing
/// profiles that never customized `hiddenLanes` (empty) inherit the new
/// default; a non-empty user choice is preserved. `schemaVersion` is bumped
/// so the migration runs once.
fn migrate(settings: &mut Settings) {
    if settings.schema_version < 2 {
        if settings.hidden_lanes.is_empty() {
            settings.hidden_lanes = crate::models::DEFAULT_HIDDEN_LANES
                .iter()
                .map(|s| s.to_string())
                .collect();
        }
        settings.schema_version = 2;
    }
}

/// Write `settings` to `path` atomically (temp file in the same directory,
/// then rename).
pub fn save_settings(path: &Path, settings: &Settings) -> std::io::Result<()> {
    let json = serde_json::to_vec_pretty(settings)?;
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(dir)?;
    let tmp_path = tmp_path_for(path);
    std::fs::write(&tmp_path, &json)?;
    std::fs::rename(&tmp_path, path)?;
    Ok(())
}

fn tmp_path_for(path: &Path) -> PathBuf {
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "settings.json".to_string());
    path.with_file_name(format!(".{file_name}.tmp"))
}

/// Merge a partial JSON patch (`Partial<Settings>`) onto `current`,
/// validating/clamping the result. Unknown fields in the patch are ignored.
pub fn apply_patch(current: &Settings, patch: &Value) -> Settings {
    let mut merged = serde_json::to_value(current).unwrap_or_else(|_| serde_json::json!({}));
    if let (Some(merged_obj), Some(patch_obj)) = (merged.as_object_mut(), patch.as_object()) {
        for (key, value) in patch_obj {
            merged_obj.insert(key.clone(), value.clone());
        }
    }
    let mut next: Settings = serde_json::from_value(merged).unwrap_or_else(|_| current.clone());
    clamp(&mut next);
    next
}

/// Clamp/validate settings fields in place to the ranges in
/// `docs/CONTRACT.md` §3. Invalid enum values fall back to the default.
fn clamp(settings: &mut Settings) {
    settings.error_window_ms = settings
        .error_window_ms
        .clamp(ERROR_WINDOW_MIN_MS, ERROR_WINDOW_MAX_MS);
    settings.refresh_interval_ms = settings
        .refresh_interval_ms
        .clamp(REFRESH_INTERVAL_MIN_MS, REFRESH_INTERVAL_MAX_MS);
    if !VALID_THEMES.contains(&settings.theme.as_str()) {
        settings.theme = "system".to_string();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_path(name: &str) -> PathBuf {
        let mut p = std::env::temp_dir();
        p.push(format!("agent-monitoring-settings-test-{name}-{}.json", std::process::id()));
        p
    }

    #[test]
    fn load_missing_file_returns_defaults() {
        let path = temp_path("missing");
        let s = load_settings(&path);
        assert_eq!(s, Settings::default());
    }

    #[test]
    fn save_then_load_round_trips() {
        let path = temp_path("roundtrip");
        let mut s = Settings::default();
        s.error_window_ms = 60_000;
        s.theme = "dark".to_string();
        save_settings(&path, &s).unwrap();
        let loaded = load_settings(&path);
        assert_eq!(loaded, s);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn load_invalid_json_returns_defaults() {
        let path = temp_path("invalid");
        std::fs::write(&path, b"not json").unwrap();
        let s = load_settings(&path);
        assert_eq!(s, Settings::default());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn clamp_rejects_out_of_range_error_window() {
        let mut s = Settings::default();
        s.error_window_ms = 5; // below min
        clamp(&mut s);
        assert_eq!(s.error_window_ms, ERROR_WINDOW_MIN_MS);

        s.error_window_ms = 999_999_999; // above max
        clamp(&mut s);
        assert_eq!(s.error_window_ms, ERROR_WINDOW_MAX_MS);
    }

    #[test]
    fn clamp_rejects_out_of_range_refresh_interval() {
        let mut s = Settings::default();
        s.refresh_interval_ms = 10;
        clamp(&mut s);
        assert_eq!(s.refresh_interval_ms, REFRESH_INTERVAL_MIN_MS);

        s.refresh_interval_ms = 50_000;
        clamp(&mut s);
        assert_eq!(s.refresh_interval_ms, REFRESH_INTERVAL_MAX_MS);
    }

    #[test]
    fn clamp_rejects_invalid_theme() {
        let mut s = Settings::default();
        s.theme = "neon".to_string();
        clamp(&mut s);
        assert_eq!(s.theme, "system");
    }

    #[test]
    fn apply_patch_merges_partial_fields_only() {
        let current = Settings::default();
        let patch = json!({ "errorWindowMs": 120_000, "theme": "light" });
        let updated = apply_patch(&current, &patch);
        assert_eq!(updated.error_window_ms, 120_000);
        assert_eq!(updated.theme, "light");
        // Untouched fields keep their previous values.
        assert_eq!(updated.refresh_interval_ms, current.refresh_interval_ms);
        assert_eq!(updated.hidden_lanes, current.hidden_lanes);
    }

    #[test]
    fn apply_patch_clamps_invalid_values() {
        let current = Settings::default();
        let patch = json!({ "errorWindowMs": 1, "theme": "rainbow" });
        let updated = apply_patch(&current, &patch);
        assert_eq!(updated.error_window_ms, ERROR_WINDOW_MIN_MS);
        assert_eq!(updated.theme, "system");
    }

    #[test]
    fn apply_patch_ignores_unknown_fields() {
        let current = Settings::default();
        let patch = json!({ "notARealField": 42 });
        let updated = apply_patch(&current, &patch);
        assert_eq!(updated, current);
    }

    #[test]
    fn default_settings_hide_fork_and_subagent() {
        let s = Settings::default();
        assert_eq!(s.schema_version, 2);
        assert_eq!(s.hidden_lanes, vec!["fork".to_string(), "subagent".to_string()]);
    }

    #[test]
    fn v1_settings_migrate_empty_hidden_lanes_to_default() {
        let path = temp_path("migrate-empty");
        let old = json!({
            "schemaVersion": 1,
            "errorWindowMs": 300000,
            "refreshIntervalMs": 1500,
            "dshStatePath": "~/.dsh/agent-monitor/bridge-state.json",
            "hiddenLanes": [],
            "theme": "system",
            "includeExternal": true,
            "wizardCompleted": true
        });
        std::fs::write(&path, serde_json::to_vec(&old).unwrap()).unwrap();
        let s = load_settings(&path);
        assert_eq!(s.schema_version, 2);
        assert_eq!(s.hidden_lanes, vec!["fork".to_string(), "subagent".to_string()]);
        assert!(s.wizard_completed);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn v1_settings_migration_preserves_custom_hidden_lanes() {
        let path = temp_path("migrate-custom");
        let old = json!({
            "schemaVersion": 1,
            "errorWindowMs": 300000,
            "refreshIntervalMs": 1500,
            "dshStatePath": "~/.dsh/agent-monitor/bridge-state.json",
            "hiddenLanes": ["codex"],
            "theme": "system",
            "includeExternal": true,
            "wizardCompleted": false
        });
        std::fs::write(&path, serde_json::to_vec(&old).unwrap()).unwrap();
        let s = load_settings(&path);
        assert_eq!(s.schema_version, 2);
        assert_eq!(s.hidden_lanes, vec!["codex".to_string()]);
        let _ = std::fs::remove_file(&path);
    }
}
