//! Staging of the DSH plugin bundles carried inside the app resources
//! (`Contents/Resources/dsh-plugins/`) into a stable user-owned plugin root
//! (`~/.dsh/agent-monitor/plugins/`).

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const BUNDLED_PLUGINS: [&str; 3] = [
    "dsh-bridge",
    "dsh-provider-claude-continuable",
    "dsh-provider-codex-continuable",
];
pub const INSTALL_VERSION_FILE: &str = ".install-version";

const RESOURCES_MISSING: &str = "RESOURCES_MISSING";
const STAGE_FAILED: &str = "STAGE_FAILED";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInstallStatus {
    pub resources_available: bool,
    pub staged: bool,
    pub staged_version: Option<String>,
    pub bundled_version: String,
}

/// Root of the DSH plugin resources inside a Tauri resource dir.
pub fn plugin_resource_root(resource_dir: &Path) -> PathBuf {
    resource_dir.join("dsh-plugins")
}

/// Copy all bundled DSH plugins into `staging_root`.
///
/// Each bundle directory is replaced atomically: the new tree is copied to a
/// temporary sibling first, then swapped in; old trees are restored if any
/// swap or the version marker write fails. `.install-version` is written last
/// so a caller never observes a new version marker over old bundles.
pub fn stage_plugins(
    resource_root: &Path,
    staging_root: &Path,
    version: &str,
) -> Result<Vec<String>, String> {
    ensure_resources(resource_root)?;
    if version.trim().is_empty() {
        return Err(format!("{STAGE_FAILED}: install version is empty"));
    }
    fs::create_dir_all(staging_root).map_err(|err| {
        format!(
            "{STAGE_FAILED}: create staging root {}: {err}",
            staging_root.display()
        )
    })?;

    let token = uuid::Uuid::new_v4().simple().to_string();
    let mut temps: Vec<(String, PathBuf)> = Vec::with_capacity(BUNDLED_PLUGINS.len());
    for bundle in BUNDLED_PLUGINS {
        let source = resource_root.join(bundle);
        let temp = staging_root.join(format!(".{bundle}.tmp-{token}"));
        if let Err(err) = copy_dir_recursive(&source, &temp) {
            cleanup_temps(&temps, &temp);
            return Err(format!("{STAGE_FAILED}: copy bundle {bundle}: {err}"));
        }
        temps.push((bundle.to_string(), temp));
    }

    let version_temp = staging_root.join(format!(".install-version.tmp-{token}"));
    if let Err(err) = fs::write(&version_temp, version) {
        cleanup_temps(&temps, &version_temp);
        return Err(format!(
            "{STAGE_FAILED}: write temporary version marker: {err}"
        ));
    }

    let mut swapped: Vec<(PathBuf, Option<PathBuf>)> = Vec::with_capacity(BUNDLED_PLUGINS.len());
    let mut swap_error: Option<String> = None;
    for (bundle, temp) in &temps {
        let target = staging_root.join(bundle);
        let had_existing = fs::symlink_metadata(&target).is_ok();
        let backup = staging_root.join(format!(".{bundle}.old-{token}"));
        if had_existing {
            if let Err(err) = fs::rename(&target, &backup) {
                swap_error = Some(format!(
                    "{STAGE_FAILED}: move existing {bundle} aside: {err}"
                ));
                break;
            }
        }
        match fs::rename(temp, &target) {
            Ok(()) => swapped.push((target, had_existing.then_some(backup))),
            Err(err) => {
                if had_existing {
                    let _ = fs::rename(&backup, &target);
                }
                swap_error = Some(format!("{STAGE_FAILED}: activate bundle {bundle}: {err}"));
                break;
            }
        }
    }

    if let Some(err) = swap_error {
        rollback_swaps(&swapped);
        cleanup_temps(&temps, &version_temp);
        return Err(err);
    }

    let version_target = staging_root.join(INSTALL_VERSION_FILE);
    if let Err(err) = fs::rename(&version_temp, &version_target) {
        rollback_swaps(&swapped);
        cleanup_temps(&temps, &version_temp);
        return Err(format!(
            "{STAGE_FAILED}: write {INSTALL_VERSION_FILE}: {err}"
        ));
    }

    for (_, backup) in &swapped {
        if let Some(backup) = backup {
            if let Err(err) = remove_path(backup) {
                return Err(format!(
                    "{STAGE_FAILED}: remove backup {}: {err}",
                    backup.display()
                ));
            }
        }
    }

    Ok(BUNDLED_PLUGINS
        .iter()
        .map(|bundle| bundle.to_string())
        .collect())
}

/// Read the current install status without modifying the filesystem.
pub fn read_install_status(
    resource_root: &Path,
    staging_root: &Path,
    bundled_version: &str,
) -> PluginInstallStatus {
    let resources_available = ensure_resources(resource_root).is_ok();
    let staged_version = fs::read_to_string(staging_root.join(INSTALL_VERSION_FILE))
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let staged = staged_version.is_some()
        && BUNDLED_PLUGINS
            .iter()
            .all(|bundle| staging_root.join(bundle).is_dir());
    PluginInstallStatus {
        resources_available,
        staged,
        staged_version,
        bundled_version: bundled_version.to_string(),
    }
}

fn ensure_resources(resource_root: &Path) -> Result<(), String> {
    if !resource_root.is_dir() {
        return Err(format!(
            "{RESOURCES_MISSING}: resource root not found: {}",
            resource_root.display()
        ));
    }
    for bundle in BUNDLED_PLUGINS {
        if !resource_root.join(bundle).is_dir() {
            return Err(format!(
                "{RESOURCES_MISSING}: missing bundle {bundle} under {}",
                resource_root.display()
            ));
        }
    }
    Ok(())
}

fn cleanup_temps(temps: &[(String, PathBuf)], version_temp: &Path) {
    for (_, path) in temps {
        let _ = remove_path(path);
    }
    let _ = remove_path(version_temp);
}

fn rollback_swaps(swapped: &[(PathBuf, Option<PathBuf>)]) {
    for (target, backup) in swapped.iter().rev() {
        let _ = remove_path(target);
        if let Some(backup) = backup {
            let _ = fs::rename(backup, target);
        }
    }
}

fn remove_path(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.is_dir() {
                fs::remove_dir_all(path)
            } else {
                fs::remove_file(path)
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn copy_dir_recursive(source: &Path, destination: &Path) -> io::Result<()> {
    fs::create_dir_all(destination)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let source_path = entry.path();
        let destination_path = destination.join(entry.file_name());
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            copy_dir_recursive(&source_path, &destination_path)?;
        } else if file_type.is_file() {
            fs::copy(&source_path, &destination_path)?;
        } else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unsupported entry in bundle: {}", source_path.display()),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::{Path, PathBuf};
    use tempfile::tempdir;

    const BUNDLES: [&str; 3] = [
        "dsh-bridge",
        "dsh-provider-claude-continuable",
        "dsh-provider-codex-continuable",
    ];

    fn write_bundle(resources_root: &Path, bundle: &str, marker: &str) {
        let dir = resources_root.join(bundle);
        fs::create_dir_all(dir.join("control")).unwrap();
        fs::write(
            dir.join("package.json"),
            format!("{{\"name\":\"{bundle}\",\"marker\":\"{marker}\"}}\n"),
        )
        .unwrap();
        fs::write(dir.join("index.js"), format!("// {bundle} {marker}\n")).unwrap();
        fs::write(dir.join("cordis.patch.yml"), "plugins: {}\n").unwrap();
        if bundle == "dsh-bridge" {
            fs::write(
                dir.join("control").join("socket-server.js"),
                format!("// {bundle} {marker}\n"),
            )
            .unwrap();
        }
    }

    fn write_resources(resource_dir: &Path, marker: &str) -> PathBuf {
        let root = plugin_resource_root(resource_dir);
        for bundle in BUNDLES {
            write_bundle(&root, bundle, marker);
        }
        root
    }

    #[test]
    fn plugin_resource_root_joins_dsh_plugins() {
        let base = Path::new("/Applications/Agent Monitoring.app/Contents/Resources");
        assert_eq!(plugin_resource_root(base), base.join("dsh-plugins"));
    }

    #[test]
    fn stage_plugins_copies_all_bundles_and_writes_install_version() {
        let tmp = tempdir().unwrap();
        let resource_dir = tmp.path().join("Resources");
        let resources_root = write_resources(&resource_dir, "v1");
        let staging_root = tmp.path().join("state").join("plugins");

        let staged = stage_plugins(&resources_root, &staging_root, "0.2.1").unwrap();
        assert_eq!(staged, BUNDLES);

        for bundle in BUNDLES {
            let src = resources_root.join(bundle);
            let dst = staging_root.join(bundle);
            assert!(
                dst.join("package.json").is_file(),
                "missing package.json for {bundle}"
            );
            assert_eq!(
                fs::read_to_string(dst.join("package.json")).unwrap(),
                fs::read_to_string(src.join("package.json")).unwrap()
            );
            assert_eq!(
                fs::read_to_string(dst.join("index.js")).unwrap(),
                fs::read_to_string(src.join("index.js")).unwrap()
            );
            assert_eq!(
                fs::read_to_string(dst.join("cordis.patch.yml")).unwrap(),
                fs::read_to_string(src.join("cordis.patch.yml")).unwrap()
            );
        }
        assert_eq!(
            fs::read_to_string(
                staging_root
                    .join("dsh-bridge")
                    .join("control")
                    .join("socket-server.js")
            )
            .unwrap(),
            "// dsh-bridge v1\n"
        );
        assert_eq!(
            fs::read_to_string(staging_root.join(".install-version"))
                .unwrap()
                .trim(),
            "0.2.1"
        );
    }

    #[test]
    fn stage_plugins_replaces_existing_staging_atomically() {
        let tmp = tempdir().unwrap();
        let resource_dir = tmp.path().join("Resources");
        let resources_root = write_resources(&resource_dir, "new");
        let staging_root = tmp.path().join("plugins");

        // Old install from a previous app version, including a stale file.
        for bundle in BUNDLES {
            let dir = staging_root.join(bundle);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("index.js"), "// old\n").unwrap();
        }
        fs::write(staging_root.join("dsh-bridge").join("stale.txt"), "stale\n").unwrap();
        fs::write(staging_root.join(".install-version"), "0.2.0\n").unwrap();

        let staged = stage_plugins(&resources_root, &staging_root, "0.2.1").unwrap();
        assert_eq!(staged, BUNDLES);

        for bundle in BUNDLES {
            assert_eq!(
                fs::read_to_string(staging_root.join(bundle).join("index.js")).unwrap(),
                format!("// {bundle} new\n")
            );
        }
        assert!(!staging_root.join("dsh-bridge").join("stale.txt").exists());
        assert_eq!(
            fs::read_to_string(staging_root.join(".install-version"))
                .unwrap()
                .trim(),
            "0.2.1"
        );

        // No leftover temp/backup directories from the swap.
        let mut entries: Vec<String> = fs::read_dir(&staging_root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        entries.sort();
        assert_eq!(
            entries,
            vec![
                ".install-version",
                "dsh-bridge",
                "dsh-provider-claude-continuable",
                "dsh-provider-codex-continuable",
            ]
        );
    }

    #[test]
    fn stage_plugins_missing_resource_root_returns_resources_missing() {
        let tmp = tempdir().unwrap();
        let missing = tmp.path().join("does-not-exist");
        let staging_root = tmp.path().join("plugins");
        fs::create_dir_all(staging_root.join("dsh-bridge")).unwrap();
        fs::write(staging_root.join("dsh-bridge").join("index.js"), "// old\n").unwrap();
        fs::write(staging_root.join(".install-version"), "0.2.0").unwrap();

        let err = stage_plugins(&missing, &staging_root, "0.2.1").unwrap_err();
        assert!(err.contains("RESOURCES_MISSING"), "unexpected error: {err}");

        // Existing staging is untouched when resources are missing.
        assert_eq!(
            fs::read_to_string(staging_root.join("dsh-bridge").join("index.js")).unwrap(),
            "// old\n"
        );
        assert_eq!(
            fs::read_to_string(staging_root.join(".install-version")).unwrap(),
            "0.2.0"
        );
    }

    #[test]
    fn stage_plugins_missing_bundle_returns_resources_missing() {
        let tmp = tempdir().unwrap();
        let resource_dir = tmp.path().join("Resources");
        let resources_root = write_resources(&resource_dir, "new");
        fs::remove_dir_all(resources_root.join("dsh-provider-codex-continuable")).unwrap();

        let staging_root = tmp.path().join("plugins");
        let err = stage_plugins(&resources_root, &staging_root, "0.2.1").unwrap_err();
        assert!(err.contains("RESOURCES_MISSING"), "unexpected error: {err}");
        assert!(!staging_root.exists());
    }

    #[test]
    fn read_install_status_reports_resources_and_staged_version() {
        let tmp = tempdir().unwrap();
        let resource_dir = tmp.path().join("Resources");
        let resources_root = plugin_resource_root(&resource_dir);
        let staging_root = tmp.path().join("plugins");

        let status = read_install_status(&resources_root, &staging_root, "0.2.1");
        assert_eq!(
            status,
            PluginInstallStatus {
                resources_available: false,
                staged: false,
                staged_version: None,
                bundled_version: "0.2.1".to_string(),
            }
        );

        write_resources(&resource_dir, "v1");
        let status = read_install_status(&resources_root, &staging_root, "0.2.1");
        assert!(status.resources_available);
        assert!(!status.staged);
        assert_eq!(status.staged_version, None);
        assert_eq!(status.bundled_version, "0.2.1");

        stage_plugins(&resources_root, &staging_root, "0.2.1").unwrap();
        let status = read_install_status(&resources_root, &staging_root, "0.2.1");
        assert!(status.resources_available);
        assert!(status.staged);
        assert_eq!(status.staged_version.as_deref(), Some("0.2.1"));
        assert_eq!(status.bundled_version, "0.2.1");

        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["resourcesAvailable"], true);
        assert_eq!(json["staged"], true);
        assert_eq!(json["stagedVersion"], "0.2.1");
        assert_eq!(json["bundledVersion"], "0.2.1");

        // A staging dir missing one bundle is not considered installed even
        // though the version marker still exists.
        fs::remove_dir_all(staging_root.join("dsh-bridge")).unwrap();
        let status = read_install_status(&resources_root, &staging_root, "0.2.2");
        assert!(status.resources_available);
        assert!(!status.staged);
        assert_eq!(status.staged_version.as_deref(), Some("0.2.1"));
        assert_eq!(status.bundled_version, "0.2.2");
    }
}
