# Agent Monitoring

Standalone macOS desktop dashboard that shows which AI agents are working, idle, or in
error — both inside DeepSeek Harness (DSH Desktop) and outside DSH (Claude CLI profiles,
Codex CLI).

- **Stack**: Tauri 2 (Rust) + SvelteKit/Svelte 5 + TypeScript, `bun` for all JS tooling.
- **UI**: radial graph whose hub, **Agentic Code**, *is* the DSH lead node itself — click it
  to inspect Lead sessions — surrounded by an outer ring of lane-only nodes (one per
  subagent/external lane), connected by hub→lane edges. Below: "Working now" list + node
  detail panel + Settings + first-run wizard.
- **Status**: `active` / `idle` / `error` / `offline`; the error window defaults to
  5 minutes and is configurable in Settings.
- **Inside DSH**: a small DSH Host plugin (`dsh-bridge/`) writes derived live state with a
  heartbeat to `~/.dsh/agent-monitor/bridge-state.json`.
- **Outside DSH**: Rust collector reads the macOS process table for `claude` processes
  (`CLAUDE_CONFIG_DIR` → profile) and `codex app-server`, plus bounded transcript metadata
  for model/task title. The default Claude profile lane (`Claude Desktop`) only appears
  while a default-profile Claude process is alive or its latest session is younger than
  30 minutes. Active models for Claude/Codex subagents are resolved best-effort from the
  Claude project `.claude/settings.local.json` / `.claude/settings.json` (nearest
  ancestor of the live process cwd, then profile/user settings), Codex config or newest
  rollout (`model`), and DSH-native child agent model; shown in the Working now list and
  node inspector.
- **Default hidden lanes**: `Fork` and `Subagent` are hidden in a fresh profile; unhide
  them from **Settings → Hidden lanes**.

Architecture and contracts:
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- [`docs/CONTRACT.md`](docs/CONTRACT.md) — bridge state schema, IPC commands, TS types, merge/status rules
- [`docs/DSH-RUNTIME-NOTES.md`](docs/DSH-RUNTIME-NOTES.md) — verified DSH 0.4.0-rc.2 APIs/events

## Screenshots

![Agent Monitoring dashboard in browser demo mode](docs/screenshots/graph-list-dark.png)

More in [`docs/screenshots`](docs/screenshots). Screenshots use the built-in demo preview
data, not a live account.

## Prerequisites

1. **DeepSeek Harness (DSH) Desktop** — install the desktop app from the official
   [DeepSeek Harness page](https://deepseek.com/harness) and open it at least once.
   Tested with DSH Desktop `0.4.0-rc.2` on macOS.
   - For live in-DSH agent state, install the bridge plugin from this repo:
     **DSH → Plugins → Add plugin** and choose the `dsh-bridge/` directory (or, from an
     agent session, `plugin_manager` `install_bundle` with that directory's path).
   - Without DSH the dashboard still runs in **external-only** mode (Claude / Codex
     processes outside DSH).
2. **macOS** (arm64 tested) with Xcode Command Line Tools.
3. **Rust / Cargo** — tested with `rustc 1.101.0` (install via
   [rustup](https://rustup.rs) or `brew install rust`).
4. **bun** — tested with `1.4.5` ([bun.sh](https://bun.sh)). Use `bun` for all JS
   tooling; this project does not use node/npm/pnpm.

## Development

```sh
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"
bun install

# frontend only (browser demo mode, port 1420)
bun run dev

# full desktop app (Vite + Tauri)
bun run tauri dev

# checks / tests
bun run check
bun run build
cargo test --manifest-path src-tauri/Cargo.toml
cargo run --manifest-path src-tauri/Cargo.toml --example live_probe   # print live merged snapshot

# package .app/.dmg
bun run tauri build
```

The frontend falls back to a browser demo when `window.__TAURI_INTERNALS__` is absent;
inside Tauri it calls the real IPC commands (`get_snapshot`, `get_settings`,
`update_settings`, `get_wizard_state`, `complete_wizard`, `open_state_dir`).

## DSH bridge plugin

`dsh-bridge/` is a Host-only DSH plugin bundle (`@local/agent-monitor-bridge`). While DSH
Desktop runs it writes `~/.dsh/agent-monitor/bridge-state.json` atomically at least once
per second; the dashboard considers the bridge online when `now - heartbeatAt <= 5000 ms`.

The first-run wizard in the app checks the bridge state file and shows heartbeat, DSH
version and visible lanes. If DSH is not connected, the app can continue in external-only
mode; DSH nodes show `offline` and reconnect automatically once the heartbeat appears.

## Privacy

- No credentials, API keys, or full prompts are stored or shown.
- Task title = `description` argument of the subagent tool call (short label); error
  messages are truncated (≤300 chars); transcript reads are bounded metadata only.
- Bridge state file is written with mode `0600` where possible.

## Releases

Pushing a version tag builds the macOS app and publishes it to GitHub:

```sh
git tag v0.1.0
git push origin v0.1.0
```

This triggers [`.github/workflows/release.yml`](.github/workflows/release.yml) on a
macOS Apple Silicon (arm64) GitHub-hosted runner, which runs `bun install
--frozen-lockfile` and `bun run tauri build`, then attaches the resulting `.dmg` (and a
zipped `.app`) to the GitHub Release created for that tag. `workflow_dispatch` is also
enabled for a manual test build without creating a release.

**Signing**: the build is currently unsigned and not notarized. On a machine with
Gatekeeper enabled, opening the downloaded app may require right-click → Open, or
clearing the quarantine attribute:

```sh
xattr -dr com.apple.quarantine "/Applications/Agent Monitoring.app"
```

To sign and notarize future builds, add an Apple Developer certificate and credentials
as repository secrets and wire them into the `tauri build` step as environment
variables (see the [Tauri code signing docs](https://tauri.app/distribute/sign/macos/)):
`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`,
`APPLE_PASSWORD`, `APPLE_TEAM_ID`.

## Repository layout

```
docs/            architecture, contract, DSH runtime notes, screenshots
dsh-bridge/      DSH Host plugin bundle (live state exporter)
src-tauri/       Tauri 2 Rust backend (bridge reader, collector, aggregator, settings, IPC)
src/             SvelteKit/Svelte 5 frontend
static/          static assets
```
