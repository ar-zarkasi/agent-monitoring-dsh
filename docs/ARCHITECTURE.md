# Architecture — Agent Monitoring

Status: accepted (2026-12-30)

## Goal

A standalone macOS desktop dashboard that shows, at a glance, which AI agents are working,
idle, or in error — both agents inside DeepSeek Harness (DSH Desktop) and agents running
outside DSH (Claude CLI profiles, Codex CLI). Visual language is a 9router-style radial
graph plus a list of working agents; clicking a node shows details; the error window is
configurable in Settings (default 5 minutes).

## Decision

- **Desktop app**: Tauri 2. Rust backend, Svelte 5 + Vite + TypeScript frontend.
- **JS tooling**: `bun` only (`bun install`, `bun run ...`, `bunx`). Do not depend on `node`
  or `pnpm`/`npm` in scripts. Vite/tsc run through bun.
- **Repo**: `agent-monitoring/`. Git is initialized by the user.
- **DSH live state** comes from a small DSH Host plugin bundle in `dsh-bridge/` installed in
  the DSH `desktop` profile. It exports derived state to a JSON file with a heartbeat.
- **Outside-DSH state** is collected natively by the Rust backend (process table + session
  transcript metadata).

### Why not web in a container (Go + Svelte)

A container on macOS runs in a Linux VM: it cannot read the host process table
(`ps eww` for `claude`/`codex` processes) and cannot read DSH's in-process agent state.
A containerised dashboard would still need a host-side collector/exporter and volume
mounts or a network bridge, i.e. more moving parts than the desktop app for the same data.
Go + Svelte on the host would work, but the user chooses desktop; Rust fits Tauri.

### Why not a DSH UI plugin

The dashboard must also show agents running outside DSH and be a standalone app that keeps
working when DSH is closed. A DSH plugin is still used, but only as the live-state bridge.

## Components and data flow

```
┌──────────────────────────── DSH Desktop (Electron process) ────────────────────────────┐
│ dsh-bridge plugin (Host-only ESM)                                                      │
│  - ctx.agents (lead + native subagents), agent/status, agent/error                     │
│  - subagent/start, subagent/end, provider-added/removed                                │
│  - ctx.tools.getAll() -> subagent_* catalog                                            │
│  - session/event tool/call -> task title (description arg) + model                     │
│  writes atomically every <=1s:                                                         │
│  control (Fase 1): control.sock 0600, control-token 0600, control-audit.log            │
└───────────────────────────────────────┬─────────────────────────────────────────────────┘
                                        v
                 ~/.dsh/agent-monitor/bridge-state.json  (heartbeatAt, schemaVersion 1)
                                        │
┌───────────────────── Agent Monitoring desktop app (Tauri) ─────────────────────────────┐
│ Rust core                                                                              │
│  bridge_reader  ── reads bridge-state.json, freshness = heartbeat < 5s                 │
│  collector      ── ps eww (claude profiles via CLAUDE_CONFIG_DIR, codex app-server)    │
│                   + transcript metadata (model, task title, session id)                │
│  aggregator     ── merges bridge + external per lane, applies errorWindowMs,           │
│                   computes status active/idle/error/offline, builds Snapshot           │
│  settings       ── JSON in app config dir (errorWindowMs=300000, refresh, wizard)      │
│  control_client -- token + NDJSON to control.sock, no retries (CONTRACT 6.3)           │
│ Tauri IPC commands: get_snapshot, get_settings, update_settings, get_wizard_state ...  │
│                                                                                        │
│ Svelte 5 UI (WebView)                                                                  │
│  graph + working list + node detail + settings + first-run wizard                     │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

### DSH connection and first-run wizard

In-DSH live state only exists inside the DSH process; it cannot be read from disk in real
time. Therefore the wizard connects to DSH Desktop via the bridge:

1. Detect DSH Desktop running (main process / listening `127.0.0.1:63122`).
2. Verify `~/.dsh/agent-monitor/bridge-state.json` exists and is fresh (heartbeat).
   If missing, offer **Install DSH plugins**, which installs the bundles shipped in the
   app resources into the DSH `desktop` profile.
3. Test connection: show heartbeat, DSH version, number of visible lanes/sessions.
4. If DSH is not available the user may continue in **external-only** mode; external
   agents are still collected. DSH nodes show `offline` and reconnect automatically once
   the bridge heartbeat appears.

No DSH session cookie/token is used by the dashboard. The bridge file is local to the
user account. Nothing reads DSH credentials or prompt bodies.

### Control plane (Fase 1)

The read path (`bridge-state.json`) is unchanged. The bridge also opens a local Unix
socket, `control.sock`, and writes a per-`apply()` random token to `control-token`
(both in `~/.dsh/agent-monitor/`, mode 0600). The app sends one token-authenticated NDJSON
request per action (definitions, child model switch, interrupt). Actions form a closed
table in `dsh-bridge/control/actions.js`. Each accepted or rejected request is audit-logged
as `{at, action, ok, errorCode?}`. Params and the token are never logged. If the socket or
token is missing, the app stays read-only. The protocol is in CONTRACT §6. The DSH calls
behind each action are in DSH-RUNTIME-NOTES. Because DSH does not hot-reload a rewritten
bundle, every definition change and default-model change installs an override or generated
bundle, and DSH may need a restart for it to take effect (`restart-required`).

### Graceful external model switch (Fase 2)

Two continuable provider bundles (`dsh-provider-claude-continuable`,
`dsh-provider-codex-continuable`) keep one DSH `SubagentRun` open across turns. Each
registers a Cordis control service. `externalModelSwitch` in `dsh-bridge` delegates to it.
The switch waits for a turn boundary up to `graceMs`. Otherwise it hard-interrupts the turn.
Codex switches in place with a per-turn `model` on the same thread (confirmed live). Claude
uses streaming `setModel()` and `interrupt()` (streaming core and end-to-end DSH switch/
hard-stop continuation both live-verified). The
caveats (no rollback of in-flight tool effects, elevated session lifetime) are in the README
"Known limitations" section.

## Status model

Each node is `active`, `idle`, `error`, or `offline`.

- `active`: lead has a running session, or a lane has >=1 active subagent run (bridge)
  or >=1 live external process (collector).
- `error`: not active, and the last error happened within `settings.errorWindowMs`
  (default 300000 ms = 5 minutes). Cleared by the next successful/started run.
- `offline`: node belongs to DSH state and the bridge heartbeat is stale/missing and
  there is no external process for the lane. The lead node is `offline` when DSH is down.
- `idle`: otherwise.

`aborted` is recorded as an outcome but does not mark the node as `error`.

Default hidden lanes: `fork` and `subagent` (Settings → Hidden lanes can unhide them).
`hiddenLanes` is applied in the UI so every lane stays available in Settings.

External default-profile lane: lane `claude`, displayed as **Claude Desktop**. It is
only shown while a default-profile Claude process is alive or its newest transcript was
active within the last 30 minutes; older default-profile sessions do not create an idle
node.

## Privacy / safety

- Never persist or display credentials, API keys, or full prompts.
- Task title = the `description` argument of the subagent tool call (short label), or a
  transcript title if known. `taskPromptPreview` may hold at most 160 chars; prefer not
  to expose the full prompt at all.
- Error messages are truncated (<= 300 chars).
- Bridge state file is written with mode 0600 where possible; contains no secrets.

## Directory layout

```
agent-monitoring/
  docs/                  ARCHITECTURE.md, CONTRACT.md, DSH-RUNTIME-NOTES.md
  dsh-bridge/            DSH plugin bundle (@local/agent-monitor-bridge)
  src-tauri/             Rust backend (Tauri 2)
  src/                   SvelteKit/Svelte 5 + TS frontend (scaffolded)
  package.json           bun scripts (dev, build, tauri, check)
  vite.config.js, svelte.config.js, tsconfig.json
```

Ownership while parallel work runs: bridge agent owns `dsh-bridge/`; backend agent owns
`src-tauri/`; UI agent owns `src/` (plus UI-only assets); lead owns `docs/` and root
config integration. Do not edit another agent's directory without asking the lead.

## Verification

- Rust: `cargo test` (state machine, error window, DSH offline), `cargo build`.
- Frontend: `bun run check` / `bun run build`.
- Live: install bridge into DSH desktop profile, start a turn with a running lead and any
  configured `subagent_*` tool or native specialist, observe active; verify idle when done;
  kill DSH and verify `offline`; external `claude`/`codex` process shows active.
- Packaging: `bun run tauri build` produces `.app`/`.dmg`.
