//! Integration tests for the Tauri plugin install commands' testable bodies.
//! They run against temp resource/staging/profile dirs and a fake DSH CLI
//! script; the real `~/.dsh/profiles` is never touched.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use agent_monitoring_lib::plugin_installer::{
    plugin_resource_root, stage_plugins, PluginInstallResult, PluginInstallStatus,
};
use agent_monitoring_lib::{
    get_plugin_install_status_impl, install_dsh_plugins_impl, profile_dir_for_home,
    profile_name_from_env, resolve_dsh_paths, staging_root_for_home, DshPaths,
};
use serde_json::Value;
use tempfile::tempdir;

const BUNDLES: [(&str, &str); 3] = [
    ("dsh-bridge", "@local/agent-monitor-bridge"),
    (
        "dsh-provider-claude-continuable",
        "@local/dsh-provider-claude-continuable",
    ),
    (
        "dsh-provider-codex-continuable",
        "@local/dsh-provider-codex-continuable",
    ),
];

fn write_resources(resource_dir: &Path) {
    let root = plugin_resource_root(resource_dir);
    for (dir, package_name) in BUNDLES {
        let bundle_dir = root.join(dir);
        fs::create_dir_all(bundle_dir.join("control")).unwrap();
        fs::write(
            bundle_dir.join("package.json"),
            format!("{{\"name\":\"{package_name}\",\"version\":\"1.0.0\"}}\n"),
        )
        .unwrap();
        fs::write(bundle_dir.join("index.js"), format!("// {dir}\n")).unwrap();
        fs::write(bundle_dir.join("cordis.patch.yml"), "plugins: {}\n").unwrap();
    }
    fs::write(
        root.join("dsh-bridge/control/socket-server.js"),
        "// control server\n",
    )
    .unwrap();
}

fn write_profile_package(profile_dir: &Path, bundles: &[&str]) -> String {
    fs::create_dir_all(profile_dir).unwrap();
    let value = serde_json::json!({
        "name": "dsh-profile-desktop",
        "private": true,
        "dependencies": {},
        "dsh": { "profile": { "bundles": bundles } }
    });
    let mut raw = serde_json::to_string_pretty(&value).unwrap();
    raw.push('\n');
    fs::write(profile_dir.join("package.json"), &raw).unwrap();
    raw
}

fn profile_bundles(profile_dir: &Path) -> Vec<String> {
    let value: Value =
        serde_json::from_str(&fs::read_to_string(profile_dir.join("package.json")).unwrap())
            .unwrap();
    value["dsh"]["profile"]["bundles"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry.as_str().unwrap().to_string())
        .collect()
}

/// Creates a fake `.app` bundle with `Contents/MacOS/DeepSeek Harness` as a
/// shell script that logs every invocation, plus the CLI entry and bundled
/// pnpm files the installer resolves relative to `dsh_node`.
fn setup_fake_dsh(root: &Path) -> (PathBuf, PathBuf, PathBuf, PathBuf) {
    let app = root.join("DeepSeek Harness.app");
    let cli = app.join("Contents/MacOS/DeepSeek Harness");
    fs::create_dir_all(cli.parent().unwrap()).unwrap();
    let log = root.join("calls.log");
    let script = format!(
        "#!/bin/sh\n{{ for arg in \"$@\"; do printf '%s|' \"$arg\"; done; printf '\\n'; }} >> '{}'\n",
        log.display()
    );
    fs::write(&cli, script).unwrap();
    let mut permissions = fs::metadata(&cli).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&cli, permissions).unwrap();

    let dsh_node = app.join("Contents/Resources/app.asar/dsh");
    let cli_bin = dsh_node.join("node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js");
    fs::create_dir_all(cli_bin.parent().unwrap()).unwrap();
    fs::write(&cli_bin, "// cli\n").unwrap();

    let pnpm_bin = app.join(
        "Contents/Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs",
    );
    fs::create_dir_all(pnpm_bin.parent().unwrap()).unwrap();
    fs::write(&pnpm_bin, "// pnpm\n").unwrap();

    (app, cli, dsh_node, log)
}

#[test]
fn plugin_install_status_reports_resources_staged_and_version() {
    let tmp = tempdir().unwrap();
    let resource_dir = tmp.path().join("Resources");
    let staging_root = tmp.path().join("home/.dsh/agent-monitor/plugins");

    let status = get_plugin_install_status_impl(&resource_dir, &staging_root, "0.2.1");
    assert_eq!(
        status,
        PluginInstallStatus {
            resources_available: false,
            staged: false,
            staged_version: None,
            bundled_version: "0.2.1".to_string(),
        }
    );

    write_resources(&resource_dir);
    let status = get_plugin_install_status_impl(&resource_dir, &staging_root, "0.2.1");
    assert_eq!(
        status,
        PluginInstallStatus {
            resources_available: true,
            staged: false,
            staged_version: None,
            bundled_version: "0.2.1".to_string(),
        }
    );

    stage_plugins(
        &plugin_resource_root(&resource_dir),
        &staging_root,
        "0.2.1",
    )
    .unwrap();

    let status = get_plugin_install_status_impl(&resource_dir, &staging_root, "0.2.1");
    assert_eq!(
        status,
        PluginInstallStatus {
            resources_available: true,
            staged: true,
            staged_version: Some("0.2.1".to_string()),
            bundled_version: "0.2.1".to_string(),
        }
    );
    let json = serde_json::to_value(&status).unwrap();
    assert_eq!(json["resourcesAvailable"], true);
    assert_eq!(json["staged"], true);
    assert_eq!(json["stagedVersion"], "0.2.1");
    assert_eq!(json["bundledVersion"], "0.2.1");
}

#[test]
fn plugin_install_installs_stages_registers_and_updates_profile_with_fake_cli() {
    let tmp = tempdir().unwrap();
    let (app, cli, dsh_node, log) = setup_fake_dsh(tmp.path());
    let paths = resolve_dsh_paths(&app).unwrap();
    assert_eq!(
        paths,
        DshPaths {
            dsh_cli: cli.clone(),
            dsh_node: dsh_node.clone(),
        }
    );

    let resource_dir = tmp.path().join("Resources");
    write_resources(&resource_dir);
    let home = tmp.path().join("home");
    let staging_root = staging_root_for_home(&home);
    let profile_dir = profile_dir_for_home(&home, "desktop");
    let original_profile = write_profile_package(&profile_dir, &["@deepseek-ai/dsh-base"]);

    let result = install_dsh_plugins_impl(
        &resource_dir,
        &staging_root,
        &profile_dir,
        "0.2.1",
        &paths.dsh_cli,
        &paths.dsh_node,
    )
    .unwrap();

    assert_eq!(
        result,
        PluginInstallResult {
            profile: "desktop".to_string(),
            staged: vec![
                "dsh-bridge".to_string(),
                "dsh-provider-claude-continuable".to_string(),
                "dsh-provider-codex-continuable".to_string(),
            ],
            registered: true,
        }
    );
    for (dir, _) in BUNDLES {
        assert!(staging_root.join(dir).join("package.json").is_file());
    }
    assert_eq!(
        fs::read_to_string(staging_root.join(".install-version"))
            .unwrap()
            .trim(),
        "0.2.1"
    );
    assert_eq!(
        profile_bundles(&profile_dir),
        vec![
            "@deepseek-ai/dsh-base".to_string(),
            "@local/agent-monitor-bridge".to_string(),
            "@local/dsh-provider-claude-continuable".to_string(),
            "@local/dsh-provider-codex-continuable".to_string(),
        ]
    );
    assert_eq!(
        fs::read_to_string(profile_dir.join("package.json.bak")).unwrap(),
        original_profile
    );

    let calls = fs::read_to_string(&log).unwrap();
    let lines: Vec<&str> = calls.lines().collect();
    assert_eq!(lines.len(), 5, "unexpected CLI calls:\n{calls}");
    let cli_bin = dsh_node.join("node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js");
    for (index, (dir, _)) in BUNDLES.iter().enumerate() {
        let expected = format!(
            "{}|plugin|--profile|desktop|add|link:{}|",
            cli_bin.display(),
            staging_root.join(dir).display()
        );
        assert_eq!(lines[index], expected);
    }
    let pnpm_bin = app.join(
        "Contents/Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs",
    );
    let expected_pnpm = format!("{}|install|--prod|--ignore-scripts|", pnpm_bin.display());
    assert_eq!(lines[3], expected_pnpm);
    assert_eq!(lines[4], expected_pnpm);
}

#[test]
fn plugin_install_missing_cli_returns_dsh_not_found_without_profile_changes() {
    let tmp = tempdir().unwrap();
    let resource_dir = tmp.path().join("Resources");
    write_resources(&resource_dir);
    let staging_root = tmp.path().join("home/.dsh/agent-monitor/plugins");
    let profile_dir = tmp.path().join("home/.dsh/profiles/desktop");
    let original_profile = write_profile_package(&profile_dir, &["@deepseek-ai/dsh-base"]);
    let missing_cli = tmp.path().join("missing-DeepSeek-Harness");
    let dsh_node = tmp.path().join("dsh-node");

    let err = install_dsh_plugins_impl(
        &resource_dir,
        &staging_root,
        &profile_dir,
        "0.2.1",
        &missing_cli,
        &dsh_node,
    )
    .unwrap_err();

    assert!(err.contains("DSH_NOT_FOUND"), "unexpected error: {err}");
    assert_eq!(
        fs::read_to_string(profile_dir.join("package.json")).unwrap(),
        original_profile
    );
    assert!(!profile_dir.join("package.json.bak").exists());
    // Staging stays in place so a retry after installing DSH can proceed.
    assert!(staging_root.join("dsh-bridge").is_dir());
}

#[test]
fn plugin_install_resolve_dsh_paths_maps_macos_app_bundle_and_reports_missing_app() {
    let tmp = tempdir().unwrap();
    let (app, cli, dsh_node, _) = setup_fake_dsh(tmp.path());
    let paths = resolve_dsh_paths(&app).unwrap();
    assert_eq!(paths.dsh_cli, cli);
    assert_eq!(paths.dsh_node, dsh_node);

    let err = resolve_dsh_paths(&tmp.path().join("Missing.app")).unwrap_err();
    assert!(err.contains("DSH_NOT_FOUND"), "unexpected error: {err}");

    let app_without_cli = tmp.path().join("NoCli.app");
    fs::create_dir_all(app_without_cli.join("Contents/MacOS")).unwrap();
    let err = resolve_dsh_paths(&app_without_cli).unwrap_err();
    assert!(err.contains("DSH_NOT_FOUND"), "unexpected error: {err}");
}

#[test]
fn plugin_install_resolve_dsh_paths_accepts_real_asar_archive_layout() {
    let tmp = tempdir().unwrap();
    let app = tmp.path().join("DeepSeek Harness.app");
    let cli = app.join("Contents/MacOS/DeepSeek Harness");
    fs::create_dir_all(cli.parent().unwrap()).unwrap();
    fs::write(&cli, "#!/bin/sh\n").unwrap();
    // The packaged app ships `app.asar` as a single file; `app.asar/dsh` is a
    // virtual path usable by Electron's fs layer, not a directory on disk.
    let asar = app.join("Contents/Resources/app.asar");
    fs::create_dir_all(asar.parent().unwrap()).unwrap();
    fs::write(&asar, b"asar archive placeholder").unwrap();

    let paths = resolve_dsh_paths(&app).unwrap();
    assert_eq!(paths.dsh_cli, cli);
    assert_eq!(
        paths.dsh_node,
        app.join("Contents/Resources/app.asar/dsh")
    );
}

#[test]
fn plugin_install_profile_name_defaults_to_desktop_and_accepts_env_override() {
    assert_eq!(profile_name_from_env(None), "desktop");
    assert_eq!(profile_name_from_env(Some("")), "desktop");
    assert_eq!(profile_name_from_env(Some("   ")), "desktop");
    assert_eq!(profile_name_from_env(Some("desktop")), "desktop");
    assert_eq!(profile_name_from_env(Some(" test-profile ")), "test-profile");
    assert_eq!(profile_name_from_env(Some("../escape")), "desktop");
    assert_eq!(profile_name_from_env(Some("a/b")), "desktop");
}

#[test]
fn plugin_install_paths_derive_from_home_dsh_layout() {
    let home = Path::new("/Users/example");
    assert_eq!(
        staging_root_for_home(home),
        home.join(".dsh/agent-monitor/plugins")
    );
    assert_eq!(
        profile_dir_for_home(home, "desktop"),
        home.join(".dsh/profiles/desktop")
    );
    assert_eq!(
        profile_dir_for_home(home, "test-profile"),
        home.join(".dsh/profiles/test-profile")
    );
}
