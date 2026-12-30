//! Staging of the DSH plugin bundles carried inside the app resources
//! (`Contents/Resources/dsh-plugins/`) into a stable user-owned plugin root
//! (`~/.dsh/agent-monitor/plugins/`).

use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const BUNDLED_PLUGINS: [&str; 3] = [
    "dsh-bridge",
    "dsh-provider-claude-continuable",
    "dsh-provider-codex-continuable",
];
pub const INSTALL_VERSION_FILE: &str = ".install-version";

const RESOURCES_MISSING: &str = "RESOURCES_MISSING";
const STAGE_FAILED: &str = "STAGE_FAILED";
const DSH_NOT_FOUND: &str = "DSH_NOT_FOUND";
const PROVIDER_DEPS_FAILED: &str = "PROVIDER_DEPS_FAILED";
const PROFILE_INVALID: &str = "PROFILE_INVALID";
const MAX_COMMAND_OUTPUT_CHARS: usize = 1600;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInstallStatus {
    pub resources_available: bool,
    pub staged: bool,
    pub staged_version: Option<String>,
    pub bundled_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInstallResult {
    pub profile: String,
    pub staged: Vec<String>,
    pub registered: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct CommandSpec {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: Option<PathBuf>,
    pub env: Vec<(OsString, OsString)>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct CommandOutput {
    pub success: bool,
    pub status_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

pub(crate) trait CommandRunner {
    fn run(&self, spec: &CommandSpec) -> io::Result<CommandOutput>;
}

pub(crate) struct RealCommandRunner;

impl CommandRunner for RealCommandRunner {
    fn run(&self, spec: &CommandSpec) -> io::Result<CommandOutput> {
        let mut command = Command::new(&spec.program);
        command.args(&spec.args);
        if let Some(cwd) = &spec.cwd {
            command.current_dir(cwd);
        }
        for (key, value) in &spec.env {
            command.env(key, value);
        }
        let output = command.output()?;
        Ok(CommandOutput {
            success: output.status.success(),
            status_code: output.status.code(),
            stdout: output.stdout,
            stderr: output.stderr,
        })
    }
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

/// Register the three staged bundles with the user's DSH profile and install
/// provider dependencies with the pnpm runtime bundled inside DSH.
pub fn register_with_dsh(
    staged_root: &Path,
    profile_dir: &Path,
    dsh_cli: &Path,
    dsh_node: &Path,
) -> Result<(), String> {
    register_with_dsh_with_runner(
        staged_root,
        profile_dir,
        dsh_cli,
        dsh_node,
        &RealCommandRunner,
    )
}

/// Stage all bundled plugins, then register them with the DSH profile.
pub fn install_plugins(
    resource_root: &Path,
    staging_root: &Path,
    profile_dir: &Path,
    version: &str,
    dsh_cli: &Path,
    dsh_node: &Path,
) -> Result<PluginInstallResult, String> {
    install_plugins_with_runner(
        resource_root,
        staging_root,
        profile_dir,
        version,
        dsh_cli,
        dsh_node,
        &RealCommandRunner,
    )
}

pub(crate) fn register_with_dsh_with_runner(
    staged_root: &Path,
    profile_dir: &Path,
    dsh_cli: &Path,
    dsh_node: &Path,
    runner: &dyn CommandRunner,
) -> Result<(), String> {
    let profile = profile_name(profile_dir)?;
    let staged = staged_bundles(staged_root)?;

    // Validate the profile before invoking any external command so a bad
    // profile fails cleanly without partial registration.
    read_profile_bundles(profile_dir)?;

    if !dsh_cli.is_file() {
        return Err(format!(
            "{DSH_NOT_FOUND}: DSH executable not found: {}",
            dsh_cli.display()
        ));
    }
    let cli_bin = resolve_dsh_cli_bin(dsh_node)?;
    let pnpm_bin = resolve_pnpm_bin(dsh_node)?;

    for (bundle_dir, _) in &staged {
        let link_target = staged_root.join(bundle_dir);
        let spec = electron_node_spec(
            dsh_cli,
            &cli_bin,
            &[
                "plugin".to_string(),
                "--profile".to_string(),
                profile.clone(),
                "add".to_string(),
                format!("link:{}", link_target.display()),
            ],
            None,
        );
        run_checked(
            runner,
            &spec,
            DSH_NOT_FOUND,
            &format!("dsh plugin add {bundle_dir}"),
        )?;
    }

    for bundle_dir in BUNDLED_PLUGINS
        .iter()
        .filter(|bundle| bundle.starts_with("dsh-provider-"))
    {
        let provider_dir = staged_root.join(bundle_dir);
        if !provider_dir.is_dir() {
            return Err(format!(
                "{PROVIDER_DEPS_FAILED}: staged provider directory not found: {}",
                provider_dir.display()
            ));
        }
        let spec = electron_node_spec(
            dsh_cli,
            &pnpm_bin,
            &[
                "install".to_string(),
                "--prod".to_string(),
                "--ignore-scripts".to_string(),
            ],
            Some(provider_dir.clone()),
        );
        run_checked(
            runner,
            &spec,
            PROVIDER_DEPS_FAILED,
            &format!("pnpm install for {bundle_dir}"),
        )?;
    }

    // Select bundles only after provider dependencies are present so the
    // profile's HMR recomposition can import them on the first load.
    let bundle_names: Vec<String> = staged
        .iter()
        .map(|(_, package_name)| package_name.clone())
        .collect();
    ensure_profile_bundles(profile_dir, &bundle_names)?;

    Ok(())
}

pub(crate) fn install_plugins_with_runner(
    resource_root: &Path,
    staging_root: &Path,
    profile_dir: &Path,
    version: &str,
    dsh_cli: &Path,
    dsh_node: &Path,
    runner: &dyn CommandRunner,
) -> Result<PluginInstallResult, String> {
    let staged = stage_plugins(resource_root, staging_root, version)?;
    register_with_dsh_with_runner(staging_root, profile_dir, dsh_cli, dsh_node, runner)?;
    Ok(PluginInstallResult {
        profile: profile_name(profile_dir)?,
        staged,
        registered: true,
    })
}

fn profile_name(profile_dir: &Path) -> Result<String, String> {
    profile_dir
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty() && *name != "." && *name != "..")
        .map(str::to_string)
        .ok_or_else(|| {
            format!(
                "{PROFILE_INVALID}: profile directory has no usable name: {}",
                profile_dir.display()
            )
        })
}

fn staged_bundles(staged_root: &Path) -> Result<Vec<(String, String)>, String> {
    let mut bundles = Vec::with_capacity(BUNDLED_PLUGINS.len());
    for bundle in BUNDLED_PLUGINS {
        let package_path = staged_root.join(bundle).join("package.json");
        let raw = fs::read_to_string(&package_path).map_err(|err| {
            format!(
                "{STAGE_FAILED}: read staged package {}: {err}",
                package_path.display()
            )
        })?;
        let value: Value = serde_json::from_str(&raw).map_err(|err| {
            format!(
                "{STAGE_FAILED}: parse staged package {}: {err}",
                package_path.display()
            )
        })?;
        let name = value
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .ok_or_else(|| {
                format!(
                    "{STAGE_FAILED}: staged package {} has no name",
                    package_path.display()
                )
            })?;
        bundles.push((bundle.to_string(), name.to_string()));
    }
    Ok(bundles)
}

fn read_profile_bundles(profile_dir: &Path) -> Result<Vec<String>, String> {
    let package_path = profile_dir.join("package.json");
    let raw = fs::read_to_string(&package_path).map_err(|err| {
        format!(
            "{PROFILE_INVALID}: read profile package {}: {err}",
            package_path.display()
        )
    })?;
    let value: Value = serde_json::from_str(&raw).map_err(|err| {
        format!(
            "{PROFILE_INVALID}: parse profile package {}: {err}",
            package_path.display()
        )
    })?;
    let bundles = value
        .pointer("/dsh/profile/bundles")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            format!(
                "{PROFILE_INVALID}: {} has no dsh.profile.bundles array",
                package_path.display()
            )
        })?;
    let mut names = Vec::with_capacity(bundles.len());
    for entry in bundles {
        let name = entry.as_str().ok_or_else(|| {
            format!(
                "{PROFILE_INVALID}: {} contains a non-string bundle entry",
                package_path.display()
            )
        })?;
        names.push(name.to_string());
    }
    Ok(names)
}

fn ensure_profile_bundles(profile_dir: &Path, bundle_names: &[String]) -> Result<(), String> {
    let package_path = profile_dir.join("package.json");
    let original = fs::read(&package_path).map_err(|err| {
        format!(
            "{PROFILE_INVALID}: read profile package {}: {err}",
            package_path.display()
        )
    })?;
    let mut value: Value = serde_json::from_slice(&original).map_err(|err| {
        format!(
            "{PROFILE_INVALID}: parse profile package {}: {err}",
            package_path.display()
        )
    })?;
    let bundles = value
        .pointer_mut("/dsh/profile/bundles")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| {
            format!(
                "{PROFILE_INVALID}: {} has no dsh.profile.bundles array",
                package_path.display()
            )
        })?;
    for entry in bundles.iter() {
        if !entry.is_string() {
            return Err(format!(
                "{PROFILE_INVALID}: {} contains a non-string bundle entry",
                package_path.display()
            ));
        }
    }

    let missing: Vec<String> = bundle_names
        .iter()
        .filter(|name| {
            !bundles
                .iter()
                .any(|entry| entry.as_str() == Some(name.as_str()))
        })
        .cloned()
        .collect();
    if missing.is_empty() {
        return Ok(());
    }
    for name in missing {
        bundles.push(Value::String(name));
    }

    let mut serialized = serde_json::to_vec_pretty(&value).map_err(|err| {
        format!(
            "{PROFILE_INVALID}: serialize profile package {}: {err}",
            package_path.display()
        )
    })?;
    serialized.push(b'\n');

    let permissions = fs::metadata(&package_path)
        .map_err(|err| {
            format!(
                "{PROFILE_INVALID}: stat profile package {}: {err}",
                package_path.display()
            )
        })?
        .permissions();
    let token = uuid::Uuid::new_v4().simple().to_string();
    let temp_path = profile_dir.join(format!(".package.json.tmp-{token}"));
    fs::write(&temp_path, &serialized).map_err(|err| {
        format!(
            "{PROFILE_INVALID}: write temporary profile package {}: {err}",
            temp_path.display()
        )
    })?;
    if let Err(err) = fs::set_permissions(&temp_path, permissions) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!(
            "{PROFILE_INVALID}: set permissions on {}: {err}",
            temp_path.display()
        ));
    }
    let backup_path = profile_dir.join("package.json.bak");
    if let Err(err) = fs::write(&backup_path, &original) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!(
            "{PROFILE_INVALID}: write profile backup {}: {err}",
            backup_path.display()
        ));
    }
    if let Err(err) = fs::rename(&temp_path, &package_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!(
            "{PROFILE_INVALID}: replace profile package {}: {err}",
            package_path.display()
        ));
    }
    Ok(())
}

fn is_asar_path(path: &Path) -> bool {
    path.components().any(|component| {
        component
            .as_os_str()
            .to_string_lossy()
            .to_ascii_lowercase()
            .ends_with(".asar")
    })
}

fn resolve_dsh_cli_bin(dsh_node: &Path) -> Result<PathBuf, String> {
    let candidates = [
        dsh_node.join("node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"),
        dsh_node.join("node_modules/@deepseek-ai/dsh/lib/bin.js"),
        dsh_node.join("lib/bin.js"),
    ];
    for candidate in candidates {
        // Inside app.asar the entry is a virtual file: Rust's OS-level stat
        // cannot see it, but Electron-as-node can load it. Accept the known
        // layout when a path component ends in `.asar`.
        if candidate.is_file() || is_asar_path(&candidate) {
            return Ok(candidate);
        }
    }
    Err(format!(
        "{DSH_NOT_FOUND}: DSH CLI entry not found under {}",
        dsh_node.display()
    ))
}

fn resolve_pnpm_bin(dsh_node: &Path) -> Result<PathBuf, String> {
    for ancestor in dsh_node.ancestors().take(6) {
        let runtime = ancestor.join("runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs");
        if runtime.is_file() {
            return Ok(runtime);
        }
        let package_pnpm = ancestor.join("node_modules/pnpm/bin/pnpm.cjs");
        if package_pnpm.is_file() {
            return Ok(package_pnpm);
        }
    }
    Err(format!(
        "{PROVIDER_DEPS_FAILED}: bundled pnpm not found relative to {}",
        dsh_node.display()
    ))
}

fn electron_node_spec(
    electron: &Path,
    script: &Path,
    args: &[String],
    cwd: Option<PathBuf>,
) -> CommandSpec {
    let mut full_args = Vec::with_capacity(args.len() + 1);
    full_args.push(script.as_os_str().to_os_string());
    full_args.extend(args.iter().map(OsString::from));
    CommandSpec {
        program: electron.to_path_buf(),
        args: full_args,
        cwd,
        env: vec![(OsString::from("ELECTRON_RUN_AS_NODE"), OsString::from("1"))],
    }
}

fn run_checked(
    runner: &dyn CommandRunner,
    spec: &CommandSpec,
    error_code: &str,
    context: &str,
) -> Result<(), String> {
    match runner.run(spec) {
        Ok(output) if output.success => Ok(()),
        Ok(output) => {
            let details = bounded_output(&output.stdout, &output.stderr);
            let status = match output.status_code {
                Some(code) => format!("exit {code}"),
                None => "terminated by signal".to_string(),
            };
            if details.is_empty() {
                Err(format!("{error_code}: {context} failed ({status})"))
            } else {
                Err(format!(
                    "{error_code}: {context} failed ({status}): {details}"
                ))
            }
        }
        Err(err) => Err(format!("{error_code}: {context} could not run: {err}")),
    }
}

fn bounded_output(stdout: &[u8], stderr: &[u8]) -> String {
    let stderr = String::from_utf8_lossy(stderr);
    let stdout = String::from_utf8_lossy(stdout);
    let mut text = String::new();
    for part in [stderr.trim(), stdout.trim()] {
        if part.is_empty() {
            continue;
        }
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(part);
    }
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= MAX_COMMAND_OUTPUT_CHARS {
        return text;
    }
    let head_len = MAX_COMMAND_OUTPUT_CHARS / 3;
    let tail_len = MAX_COMMAND_OUTPUT_CHARS - head_len;
    let head: String = chars[..head_len].iter().collect();
    let tail: String = chars[chars.len() - tail_len..].iter().collect();
    format!("{head}\n...\n{tail}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::ffi::OsString;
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

    #[derive(Default)]
    struct FakeRunner {
        calls: RefCell<Vec<CommandSpec>>,
        responses: RefCell<VecDeque<io::Result<CommandOutput>>>,
    }

    impl FakeRunner {
        fn new() -> Self {
            Self::default()
        }

        fn push_ok(&self) {
            self.responses.borrow_mut().push_back(Ok(CommandOutput {
                success: true,
                status_code: Some(0),
                stdout: Vec::new(),
                stderr: Vec::new(),
            }));
        }

        fn push_failure(&self, code: i32, stderr: &str) {
            self.responses.borrow_mut().push_back(Ok(CommandOutput {
                success: false,
                status_code: Some(code),
                stdout: Vec::new(),
                stderr: stderr.as_bytes().to_vec(),
            }));
        }

        fn calls(&self) -> Vec<CommandSpec> {
            self.calls.borrow().clone()
        }
    }

    impl CommandRunner for FakeRunner {
        fn run(&self, spec: &CommandSpec) -> io::Result<CommandOutput> {
            self.calls.borrow_mut().push(spec.clone());
            self.responses.borrow_mut().pop_front().unwrap_or_else(|| {
                Ok(CommandOutput {
                    success: true,
                    status_code: Some(0),
                    stdout: Vec::new(),
                    stderr: Vec::new(),
                })
            })
        }
    }

    #[test]
    fn resolve_cli_bin_accepts_virtual_asar_path_without_real_file() {
        let root = tempdir().unwrap();
        let dsh_node = root.path().join("Resources/app.asar/dsh");
        fs::create_dir_all(&dsh_node).unwrap();
        let resolved = resolve_dsh_cli_bin(&dsh_node).unwrap();
        assert!(is_asar_path(&resolved));
        assert!(resolved.ends_with("node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"));
    }

    fn setup_dsh_tools(root: &Path) -> (PathBuf, PathBuf, PathBuf) {
        let dsh_cli = root.join("DeepSeek Harness");
        fs::write(&dsh_cli, "#!/bin/sh\n").unwrap();
        let dsh_node = root.join("Resources").join("app.asar").join("dsh");
        let cli_bin = dsh_node.join("node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js");
        fs::create_dir_all(cli_bin.parent().unwrap()).unwrap();
        fs::write(&cli_bin, "// cli\n").unwrap();
        let pnpm_bin =
            root.join("Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs");
        fs::create_dir_all(pnpm_bin.parent().unwrap()).unwrap();
        fs::write(&pnpm_bin, "// pnpm\n").unwrap();
        (dsh_cli, dsh_node, pnpm_bin)
    }

    fn write_staged_packages(staging_root: &Path) {
        let packages = [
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
        for (dir, name) in packages {
            let bundle_dir = staging_root.join(dir);
            fs::create_dir_all(&bundle_dir).unwrap();
            fs::write(
                bundle_dir.join("package.json"),
                format!("{{\"name\":\"{name}\",\"version\":\"1.0.0\"}}\n"),
            )
            .unwrap();
            fs::write(bundle_dir.join("cordis.patch.yml"), "plugins: {}\n").unwrap();
        }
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
        fs::write(
            profile_dir.join("cordis.patch.yml"),
            "profile-patch-sentinel\n",
        )
        .unwrap();
        raw
    }

    fn args_as_strings(spec: &CommandSpec) -> Vec<String> {
        spec.args
            .iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    fn has_node_mode_env(spec: &CommandSpec) -> bool {
        spec.env
            .contains(&(OsString::from("ELECTRON_RUN_AS_NODE"), OsString::from("1")))
    }

    fn profile_bundles(profile_dir: &Path) -> Vec<String> {
        let value: Value =
            serde_json::from_slice(&fs::read(profile_dir.join("package.json")).unwrap()).unwrap();
        value["dsh"]["profile"]["bundles"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry.as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn register_with_dsh_registers_bundles_and_installs_provider_deps() {
        let tmp = tempdir().unwrap();
        let (dsh_cli, dsh_node, pnpm_bin) = setup_dsh_tools(tmp.path());
        let staging_root = tmp.path().join("state").join("plugins");
        write_staged_packages(&staging_root);
        let profile_dir = tmp.path().join("profiles").join("desktop");
        let original_profile = write_profile_package(&profile_dir, &["@deepseek-ai/dsh-base"]);
        let runner = FakeRunner::new();

        register_with_dsh_with_runner(&staging_root, &profile_dir, &dsh_cli, &dsh_node, &runner)
            .unwrap();

        let calls = runner.calls();
        assert_eq!(calls.len(), 5);
        let cli_bin = dsh_node.join("node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js");
        for (index, bundle) in BUNDLED_PLUGINS.iter().enumerate() {
            let call = &calls[index];
            assert_eq!(call.program, dsh_cli);
            assert_eq!(
                args_as_strings(call),
                vec![
                    cli_bin.to_string_lossy().into_owned(),
                    "plugin".to_string(),
                    "--profile".to_string(),
                    "desktop".to_string(),
                    "add".to_string(),
                    format!("link:{}", staging_root.join(bundle).display()),
                ]
            );
            assert!(call.cwd.is_none());
            assert!(has_node_mode_env(call));
        }
        for (offset, provider) in [
            "dsh-provider-claude-continuable",
            "dsh-provider-codex-continuable",
        ]
        .iter()
        .enumerate()
        {
            let call = &calls[3 + offset];
            assert_eq!(call.program, dsh_cli);
            assert_eq!(
                args_as_strings(call),
                vec![
                    pnpm_bin.to_string_lossy().into_owned(),
                    "install".to_string(),
                    "--prod".to_string(),
                    "--ignore-scripts".to_string(),
                ]
            );
            assert_eq!(
                call.cwd.as_deref(),
                Some(staging_root.join(provider).as_path())
            );
            assert!(has_node_mode_env(call));
        }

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
        assert_eq!(
            fs::read_to_string(profile_dir.join("cordis.patch.yml")).unwrap(),
            "profile-patch-sentinel\n"
        );
        let leftover_temp = fs::read_dir(&profile_dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .any(|name| name.starts_with(".package.json.tmp-"));
        assert!(!leftover_temp);
    }

    #[test]
    fn install_plugins_second_run_is_idempotent() {
        let tmp = tempdir().unwrap();
        let (dsh_cli, dsh_node, _) = setup_dsh_tools(tmp.path());
        let resources_root = write_resources(&tmp.path().join("Resources"), "v1");
        let staging_root = tmp.path().join("state").join("plugins");
        let profile_dir = tmp.path().join("profiles").join("desktop");
        let original_profile = write_profile_package(&profile_dir, &["@deepseek-ai/dsh-base"]);
        let runner = FakeRunner::new();

        let first = install_plugins_with_runner(
            &resources_root,
            &staging_root,
            &profile_dir,
            "0.2.1",
            &dsh_cli,
            &dsh_node,
            &runner,
        )
        .unwrap();
        assert_eq!(
            first,
            PluginInstallResult {
                profile: "desktop".to_string(),
                staged: BUNDLES.iter().map(|bundle| bundle.to_string()).collect(),
                registered: true,
            }
        );
        let after_first = profile_bundles(&profile_dir);
        assert_eq!(after_first.len(), 4);

        let second = install_plugins_with_runner(
            &resources_root,
            &staging_root,
            &profile_dir,
            "0.2.1",
            &dsh_cli,
            &dsh_node,
            &runner,
        )
        .unwrap();
        assert_eq!(second, first);
        assert_eq!(profile_bundles(&profile_dir), after_first);
        for bundle in BUNDLES {
            assert_eq!(
                profile_bundles(&profile_dir)
                    .iter()
                    .filter(|name| name.as_str() == bundle)
                    .count(),
                1
            );
        }
        assert_eq!(
            fs::read_to_string(profile_dir.join("package.json.bak")).unwrap(),
            original_profile
        );
        assert_eq!(runner.calls().len(), 10);
    }

    #[test]
    fn register_with_dsh_missing_cli_returns_dsh_not_found() {
        let tmp = tempdir().unwrap();
        let (_, dsh_node, _) = setup_dsh_tools(tmp.path());
        let staging_root = tmp.path().join("plugins");
        write_staged_packages(&staging_root);
        let profile_dir = tmp.path().join("profiles").join("desktop");
        let original_profile = write_profile_package(&profile_dir, &["@deepseek-ai/dsh-base"]);
        let runner = FakeRunner::new();

        let err = register_with_dsh_with_runner(
            &staging_root,
            &profile_dir,
            &tmp.path().join("missing-electron"),
            &dsh_node,
            &runner,
        )
        .unwrap_err();

        assert!(err.contains("DSH_NOT_FOUND"), "unexpected error: {err}");
        assert!(runner.calls().is_empty());
        assert_eq!(
            fs::read_to_string(profile_dir.join("package.json")).unwrap(),
            original_profile
        );
        assert!(!profile_dir.join("package.json.bak").exists());
    }

    #[test]
    fn register_with_dsh_provider_failure_returns_bounded_output() {
        let tmp = tempdir().unwrap();
        let (dsh_cli, dsh_node, _) = setup_dsh_tools(tmp.path());
        let staging_root = tmp.path().join("plugins");
        write_staged_packages(&staging_root);
        let profile_dir = tmp.path().join("profiles").join("desktop");
        write_profile_package(&profile_dir, &["@deepseek-ai/dsh-base"]);
        let runner = FakeRunner::new();
        for _ in 0..3 {
            runner.push_ok();
        }
        let noisy_stderr = format!("ERR_PNPM_NO_MATCHING_VERSION {}", "x".repeat(10_000));
        runner.push_failure(1, &noisy_stderr);

        let err = register_with_dsh_with_runner(
            &staging_root,
            &profile_dir,
            &dsh_cli,
            &dsh_node,
            &runner,
        )
        .unwrap_err();

        assert!(
            err.contains("PROVIDER_DEPS_FAILED"),
            "unexpected error: {err}"
        );
        assert!(err.contains("ERR_PNPM_NO_MATCHING_VERSION"));
        assert!(
            err.chars().count() < 2200,
            "error output not bounded: {} chars",
            err.chars().count()
        );
        assert_eq!(runner.calls().len(), 4);
        assert!(
            staging_root
                .join("dsh-bridge")
                .join("package.json")
                .is_file()
        );
        // Provider dependencies failed, so the bundle selection must not have
        // been enabled yet; the profile keeps its original bundle list.
        assert_eq!(profile_bundles(&profile_dir).len(), 1);
    }

    #[test]
    fn register_with_dsh_invalid_profile_returns_profile_invalid() {
        let tmp = tempdir().unwrap();
        let (dsh_cli, dsh_node, _) = setup_dsh_tools(tmp.path());
        let staging_root = tmp.path().join("plugins");
        write_staged_packages(&staging_root);
        let profile_dir = tmp.path().join("profiles").join("desktop");
        fs::create_dir_all(&profile_dir).unwrap();
        fs::write(profile_dir.join("package.json"), "{ not valid json").unwrap();
        let runner = FakeRunner::new();

        let err = register_with_dsh_with_runner(
            &staging_root,
            &profile_dir,
            &dsh_cli,
            &dsh_node,
            &runner,
        )
        .unwrap_err();

        assert!(err.contains("PROFILE_INVALID"), "unexpected error: {err}");
        assert!(runner.calls().is_empty());

        fs::write(profile_dir.join("package.json"), "{\"dsh\":{}}").unwrap();
        let err = register_with_dsh_with_runner(
            &staging_root,
            &profile_dir,
            &dsh_cli,
            &dsh_node,
            &runner,
        )
        .unwrap_err();
        assert!(err.contains("PROFILE_INVALID"), "unexpected error: {err}");
        assert!(runner.calls().is_empty());
    }
}
