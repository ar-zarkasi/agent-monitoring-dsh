# Data contract

Bridge state file: `schemaVersion: 1`. Persisted Settings: `schemaVersion: 2`.

Three boundaries: (1) bridge state file, (2) Rust internal merge, (3) Tauri commands
consumed by the Svelte UI. All timestamps are epoch milliseconds (UTC).

## 1. DSH bridge state file

- Path: `~/.dsh/agent-monitor/bridge-state.json`
  (override directory with env `DSH_AGENT_MONITOR_STATE_DIR`).
- Written atomically (temp file + rename), mode 0600, by the DSH Host plugin.
- Heartbeat: rewrite at least every 1000 ms while the DSH process is alive; also write
  immediately (debounced) on lifecycle events.
- Freshness: backend treats bridge as **online** when `now - heartbeatAt <= 5000 ms`.
- On DSH shutdown the file becomes stale; stale data is never treated as active DSH state.

```jsonc
{
  "schemaVersion": 1,
  "source": "dsh-bridge",
  "instanceId": "dsh-<pid>",
  "dshVersion": "0.4.0-rc.2",
  "pid": 71056,
  "startedAt": 1767077000000,
  "heartbeatAt": 1767077123456,

  "lead": {
    "id": "lead",
    "name": "DSH Lead",
    "activeSessions": 1,
    "sessions": [
      {
        "id": "session-90b9228c-...",
        "title": "Monitor agent activity",
        "cwd": "/Users/you/workspace",
        "agentPreset": null,
        "model": { "provider": "deepseek-official", "model": "deepseek-flash", "reasoningEffort": "high" },
        "status": "running",          // "running" | "idle"
        "startedAt": 1767077000000,   // start of current running interval, null when idle unknown
        "elapsedMs": 123000,          // now - startedAt while running; last run duration while idle (or null)
        "lastActivityAt": 1767077123000,
        "lastError": { "message": "…", "at": 1767077000000 }   // or null
      }
    ],
    "lastError": { "message": "…", "at": 1767077000000 }       // or null
  },

  "lanes": [
    {
      "id": "claude-work",
      "name": "Claude Work",
      "kind": "claude",             // "claude" | "codex" | "specialist" | "fork" | "generic"
      "tool": "subagent_claude_work",
      "provider": "claude-work",
      "running": 1,
      "activeRuns": [
        {
          "runId": "run_abc",
          "sessionId": "child-session-id",
          "parentSessionId": "parent-session-id",
          "provider": "claude-work",
          "tool": "subagent_claude_work",
          "taskTitle": "Survey API endpoints",
          "model": { "provider": "anthropic", "model": "claude-sonnet-4-5" }, // or null
          "local": false,
          "startedAt": 1767077000000,
          "elapsedMs": 123000
        }
      ],
      "lastStartedAt": 1767077000000,
      "lastEndedAt": 1767077100000,
      "lastOutcome": "completed",   // "completed" | "error" | "refusal" | "aborted" | "max-tokens" | null
      "lastError": null,            // { "message": "…", "at": 1767077100000 } | null
      "recentRuns": [               // newest first, max 10, includes active runs
        {
          "runId": "run_abc", "sessionId": "…", "parentSessionId": "…",
          "provider": "claude-work", "tool": "subagent_claude_work",
          "taskTitle": "Survey API endpoints", "model": null,
          "local": false, "startedAt": 1767077000000, "endedAt": 1767077100000,
          "elapsedMs": 100000, "outcome": "completed", "error": null
        }
      ]
    }
  ],

  "summary": { "active": 1, "idle": 12, "error": 0 }   // bridge's own default-5min view; backend recomputes
}
```

### Lane catalog and mapping rules (bridge)

- Lanes are discovered from `ctx.tools.getAll()`: every tool named `subagent` or starting
  with `subagent_`. Lane id = tool suffix with `_` → `-`; `subagent` → id `subagent`
  (name "Subagent"); `subagent_fork` → id `fork` (name "Fork"). A `subagent/provider-added`
  event also adds the provider's lane when its tool is not yet in the root tool registry
  (the `spawn` routing provider is excluded; its lane is the child `agentPreset`).
- Lanes are derived dynamically from whatever subagent tools the DSH profile configures
  (for example `claude-<profile>` providers, `codex`, and specialist presets such as
  `go-engineer`); no personal lane list is hardcoded. The generic `fork` (Fork) and
  `subagent` (Subagent) lanes are always seeded. Display names are humanized from the lane
  id (for example `claude-work` → "Claude Work"); dynamically discovered lanes are sorted
  alphabetically by id, followed by the built-in `fork` then `subagent` lanes.
- Run attribution on `subagent/start(info)`:
  - `info.provider` is a configured provider name (for example `claude-<profile>` or
    `codex`), `spawn`, `fork`, or another provider.
  - For `spawn`: lane id = child session header `agentPreset` (e.g. `go-engineer`);
    fallback `subagent`. For `fork`: lane `fork`.
  - Otherwise lane id = `info.provider`.
  - If a lane id is not in the catalog, add it dynamically (name humanized).
  - `provider`: when `info.provider` is present it is recorded on the lane (for direct
    providers such as `claude-<profile>` and `codex` the provider name equals the lane
    id); Claude/Codex lanes discovered from tools default to their id as provider.
- Task title: listen to `session/event` (`tool/call`) for tool names starting with
  `subagent`; parse `arguments` JSON and take `description` (fallback `name`, then first
  80 chars of `prompt`). Queue per (parentSessionId, lane) and attach to the next
  `subagent/start` for that parent/provider. Task title max 120 chars.
- Model: prefer tool-call args `model`/`provider` (+`reasoning_effort`) when present; else
  the child agent's `agent.model.current()` captured at `subagent/start`, refreshed on
  every state write/heartbeat while the run is active, and retried at `subagent/end`
  before the child is disposed; else `null`.
- `subagent/end(info)`: `stopReason` → `lastOutcome`; `error`/`refusal` sets
  `lastError.message` from `lastAssistantMessage` text (truncate 300 chars) or the stop
  reason; clear `lastError` on `completed`. `recentRuns` ring buffer keeps last 10.
- `agent/error` for a subagent child updates that lane's `lastError`; for a root agent
  updates lead `lastError`; `agent/status` running clears the error for that agent.
- Lead sessions: live `ctx.agents.list()` entries whose `session.header.origin !== 'subagent'`.
  `model` from `agent.model.current()`; `title` from `ctx.sessionTitle.get(session)` if
  available, else null.
- Do not append events to DSH session logs; bridge state is derived-only.

## 2. External collector (Rust, internal)

- Runs `ps eww -axo pid=,ppid=,etime=,command=` every `refreshIntervalMs` (cache 1s).
- Claude process: command path contains `/claude` binary from claude-agent-sdk or CLI, and
  the line carries `CLAUDE_CONFIG_DIR=<dir>` → profile = basename(dir); lane id =
  `claude-<profile>` (e.g. `claude-work`). A process without `CLAUDE_CONFIG_DIR` belongs to
  the default profile: lane id `claude`, display name **Claude Desktop**, provider
  `external:default`. Ignore MCP children (gitea-mcp, figcraft, excalidraw) and the
  dashboard's own process.
- Codex process: command contains `codex app-server` or a codex CLI binary → lane `codex`.
- External lane if absent in bridge lanes: `kind` = claude/codex, `tool` = null,
  `provider` = `external:<profile>`.
- Transcript metadata (best effort, read-only): find the newest session transcript for a
  profile (Claude profiles: `~/.claude-profiles/<profile>/projects/**/*.jsonl`; Codex:
  `~/.codex/sessions/**/*.jsonl`), extract `sessionId`, `model`, short `taskTitle` (first
  user message/first line, <=120 chars), `startedAt`/`lastActivityAt` from mtime/first
  timestamp. Never expose full transcript content.
- The default Claude profile lane (`claude` / **Claude Desktop**) is transcript-only when
  no default-profile process is alive, so it is only included when a default-profile
  Claude process is live **or** the newest default-profile session was active within the
  last **30 minutes** (`now - lastActivityAt <= 30 * 60 * 1000`). Older default-profile
  sessions without a live process do not create a lane. Other profile lanes are not gated
  by this 30-minute rule.
- Optional: process elapsed from `etime` -> `startedAt = now - elapsedSeconds*1000`.
- Active model resolution (best effort) for Claude/Codex lanes:
  - Claude (realtime): for each live `claude` process the collector resolves its cwd via
    `lsof -a -d cwd -Fn -p <pids>` and reads Claude settings nearest-first walking up from
    cwd: `.claude/settings.local.json` (project local) → `.claude/settings.json` (project
    shared) → `~/.claude-profiles/<profile>/settings.json` → `~/.claude/settings.json`
    (user fallback); `model` or `env.ANTHROPIC_MODEL` wins at the first file that defines
    it. Report as `{ provider: "anthropic", model }` (for example project
    `"model": "sonnet"` → `anthropic/sonnet`, overriding a stale user `opus[1m]`).
    If `lsof`/cwd is unavailable, fall back to the profile/user settings.
  - Codex: top-level `model = "..."` in `~/.codex/config.toml`, else the model from the
    newest rollout transcript under `~/.codex/sessions/**/*.jsonl`; reported as
    `{ provider: "openai", model }`.
  - Each `ExternalProcess.model` uses the cwd-resolved model above; resolved lane models
    are also carried in collector output (`laneModels`) as fallback for lanes without a
    live process.

## 3. Settings (persisted JSON in Tauri app config dir)

```jsonc
{
  "schemaVersion": 2,
  "errorWindowMs": 300000,        // default 5 minutes; min 10000, max 86400000
  "refreshIntervalMs": 1500,      // min 500, max 10000
  "dshStatePath": "~/.dsh/agent-monitor/bridge-state.json",  // "~" expanded
  "hiddenLanes": ["fork", "subagent"],  // default hidden lanes; user can unhide in Settings
  "theme": "system",              // "system" | "dark" | "light"
  "includeExternal": true,
  "wizardCompleted": false
}
```

- `hiddenLanes` is applied by the frontend (graph, working list, visible summary).
  The backend snapshot always contains every lane, including hidden ones, so the Settings
  modal can list all lanes with their checked state and let the user unhide any of them.
- A `schemaVersion: 1` settings file is migrated on load: if its `hiddenLanes` is empty,
  it inherits the new default `["fork", "subagent"]`; a non-empty custom list is kept.
  `schemaVersion` becomes `2`.

## 4. Tauri IPC commands (Rust <-> Svelte)

| Command | Input | Output |
|---|---|---|
| `get_snapshot` | — | `Snapshot` (below) |
| `get_settings` | — | `Settings` |
| `update_settings` | `{ patch: Partial<Settings> }` | `Settings` (validated, persisted) |
| `get_wizard_state` | — | `WizardState` |
| `complete_wizard` | `{ mode: "connected" \| "external-only" }` | `Settings` |
| `open_state_dir` | — | `()` (opens `~/.dsh/agent-monitor` in Finder; optional) |

`WizardState`:

```ts
{
  dshProcessRunning: boolean;
  dshPid: number | null;
  bridgeStateFile: string;       // absolute expanded path
  bridgeFileExists: boolean;
  bridgeOnline: boolean;         // heartbeat fresh
  heartbeatAgeMs: number | null;
  dshVersion: string | null;
  lanesVisible: number;
  hasCompletedWizard: boolean;
}
```

`Snapshot` (final, returned by `get_snapshot`):

```ts
type Status = "active" | "idle" | "error" | "offline";
type Kind = "lead" | "claude" | "codex" | "specialist" | "fork" | "generic";

interface Model { provider: string; model: string; reasoningEffort?: string }

interface Run {
  runId: string; sessionId: string; parentSessionId: string;
  provider: string; tool: string | null; taskTitle: string;
  model: Model | null; local: boolean;
  startedAt: number; endedAt: number | null; elapsedMs: number | null;
  outcome: "running" | "completed" | "error" | "refusal" | "aborted" | "max-tokens" | null;
  error: string | null; source: "dsh-bridge";
}

interface ExternalProcess {
  pid: number; ppid: number | null; kind: "claude" | "codex";
  profile: string | null; startedAt: number; elapsedMs: number; command: string;
  model: Model | null;   // active model resolved from CLI config/settings (best effort)
}

interface ExternalSession {
  id: string; provider: "claude" | "codex"; profile: string | null;
  path: string; model: Model | null; taskTitle: string | null;
  startedAt: number | null; lastActivityAt: number; elapsedMs: number | null;
  active: boolean;
}

interface LeadSession {
  id: string; title: string | null; cwd: string | null; agentPreset: string | null;
  model: Model | null; status: "running" | "idle";
  startedAt: number | null; elapsedMs: number | null; lastActivityAt: number;
  lastError: { message: string; at: number } | null;
}

interface Node {
  id: string;            // "lead" or lane id
  name: string;
  kind: Kind;
  tool: string | null;
  provider: string | null;
  status: Status;
  activeCount: number;   // activeRuns.length + activeProcesses.length (lead: running sessions)
  sessions?: LeadSession[];                  // lead only
  activeRuns: Run[];
  activeProcesses: ExternalProcess[];
  recentRuns: Run[];                         // newest first, max 10
  recentExternalSessions: ExternalSession[]; // newest first, max 5
  lastStartedAt: number | null;
  lastEndedAt: number | null;
  lastOutcome: string | null;
  lastError: { message: string; at: number } | null;
}

interface ActiveItem {
  id: string;            // stable key e.g. "run:<runId>" | "process:<pid>" | "lead:<sessionId>"
  nodeId: string; nodeName: string; kind: "lead" | "run" | "process";
  title: string; model: Model | null;
  sessionId?: string; runId?: string; pid?: number; provider?: string;
  startedAt: number; elapsedMs: number;
}

interface Snapshot {
  generatedAt: number;
  dsh: {
    online: boolean; heartbeatAgeMs: number | null;
    version: string | null; pid: number | null; statePath: string;
  };
  errorWindowMs: number;
  summary: { active: number; idle: number; error: number; offline: number; total: number };
  nodes: Node[];          // lead first, then lanes in display order
  activeItems: ActiveItem[];
}
```

### Merge & status rules (Rust aggregator)

1. Start from bridge lanes when bridge online; when offline, start from the generic fallback
   lanes (`fork` and `subagent`). Configured subagent lanes come from the bridge payload
   when online; no configured lane list is hardcoded in the backend.
2. For each lane: attach collector `ExternalProcess` and `ExternalSession` by lane id
   (create the lane if missing; the default Claude lane is `claude`, displayed as
   **Claude Desktop**; apply the 30-minute default-profile rule from §2). `activeRuns`
   comes only from a fresh bridge.
3. Status:
   - `active` if lead has a running session / lane has `activeRuns.length > 0` or
     `activeProcesses.length > 0`.
   - else `error` if `lastError` exists and `now - lastError.at <= errorWindowMs`.
   - else `offline` if the node is DSH-owned and bridge is offline (lead always DSH-owned;
     a lane is DSH-owned when it is in the bridge catalog or is a generic fallback lane)
     with no external process.
   - else `idle`.
4. `lastError`: from bridge (`lastError`), or for external lanes from latest failed
   external info if available.
5. `summary` counts statuses over all `nodes` (including lanes the user has hidden;
   the UI recomputes the visible summary after filtering `hiddenLanes`),
   `total = nodes.length`.
6. `activeItems`: lead running sessions, every active run, every live external process,
   newest first; `elapsedMs = now - startedAt` (the UI filters out items of hidden lanes).
7. Model fill: before status calculation, every active run/process whose `model` is null
   is filled. For an active run, prefer the `model: Some` active process in the same lane
   whose `startedAt` is closest to the run's `startedAt` (this picks up realtime project
   settings such as `anthropic/sonnet`); only if none exists fall back to the resolved
   lane model from collector output (for example Codex's `openai/gpt-6.3-astra` or a
   profile/user fallback). Existing non-null models are never overwritten. `activeItems`
   for runs and processes use the filled models so the Working list and node inspector
   show the active model.
8. Node order: lead first, then bridge lanes in bridge payload order, then any generic
   fallback lanes (`fork`, `subagent`), then dynamically created external lanes
   alphabetically by lane id.

## 5. Frontend expectations

- Poll `get_snapshot` immediately and every `settings.refreshIntervalMs`.
- `get_settings` once; Settings modal edits and calls `update_settings`; on save re-poll.
- First run: if `get_wizard_state().hasCompletedWizard === false`, show wizard.
- Graph: the centre hub, labelled "Agentic Code", *is* the lead node itself (selectable,
  accessible, shows its own status/duration/count badge) — there is no separate "DSH Lead"
  node on the outer ring. The outer ring holds lane nodes only (one per subagent/external
  lane), laid out as two balanced arcs; edges run hub→lane only. Node visual states: active
  = warm gradient border + glow pulse + animated dashed edge + count badge; idle = muted;
  error = red; offline = dim dashed. Legend: Active / Error / Idle / Offline. Below:
  "Working now" list from `activeItems` with elapsed live clock (the lead's row there still
  reads "DSH Lead", matching the node's `name`; clicking it re-selects the hub).
- Clicking the hub selects it like any other node: the detail panel shows the lead's
  identity plus its "Lead sessions" section (see below).
- Node click → detail panel: name, status, kind/tool/provider, active runs (taskTitle,
  model, sessionId, runId, parentSessionId, elapsed, outcome, error), processes
  (pid, profile, startedAt, elapsed), recent runs, recent external sessions, lead sessions
  (title, cwd, model, session id, status, elapsed, last error), last error.
- Settings: error window in minutes (default 5, converts to ms), refresh interval,
  show/hide lanes (Fork and Subagent hidden by default, still listed as checked so they
  can be unhidden), include external toggle, theme (system/dark/light), DSH connection
  status and file path, re-run wizard button.
- UI language: follow `navigator.language` (Indonesian if `id*`, otherwise English), at
  minimum English; both strings for major labels recommended.

## 6. Control channel protocol

Source of truth: control-plane spec §8 (`2026-12-30-agent-monitoring-control-plane/references/spec.md`,
kept outside this repo). The bridge side lives in `dsh-bridge/control/socket-server.js` and
`actions.js`. Where this section and the spec differ, §6.1 documents what is implemented.

Transport: a Unix domain socket (macOS-only target, matches the existing Tauri 2/macOS
scope) at `$(stateDir)/control.sock`, where `stateDir` is the same directory
`bridge-state.json` already uses (`~/.dsh/agent-monitor`, overridable with
`DSH_AGENT_MONITOR_STATE_DIR`). One connection per request; newline-delimited JSON,
UTF-8:

```jsonc
// request  (one line)
{"id":"<client-generated uuid>","token":"<64 hex chars>","action":"selectChildModel","params":{...}}
// response (one line, same id)
{"id":"<same uuid>","ok":true,"result":{...}}
{"id":"<same uuid>","ok":false,"error":{"code":"MODEL_ROUTE_NOT_ALLOWED","message":"..."}}
```

- Token: 32 random bytes, hex-encoded, written atomically to `control-token` (mode
  0600) on every bridge `apply()` (i.e., rotates on DSH restart/plugin reload). The
  Rust client re-reads this file on every call — it never caches the token across a DSH
  restart.
- The socket file itself is created 0600 (owner-only) as defense in depth; the token is
  the primary control, because socket permissions alone do not stop another process
  running as the same user — nothing on this machine is defended against that, by
  design (same trust boundary the existing bridge-state file already accepts).
- Comparison is constant-time (`crypto.timingSafeEqual` sized to the expected token
  length first). A missing/garbled token file means the control plane is unavailable
  (read-only mode), not an exception.
- Every request that reaches the audit step is appended to `control-audit.log` as one
  JSON line with exactly `{at, action, ok, errorCode?}`. `action` is written only when it
  is a name in the closed action table; any other string (including unauthenticated input)
  is written as `null`. Params, the token, prompts, model API keys, and file contents are
  never logged.
- Stale files: at startup the bridge unlinks any existing `control.sock` (a crashed
  previous process, or a regular file) before listening, and rewrites `control-token`.
- Takeover: if a newer bridge instance has replaced `control.sock`, the older instance's
  `close()` leaves the path alone (it checks the socket inode first). Closing a listener
  unlinks its path, so the older instance does not call `close()` on the listener in that
  case; its listening fd remains until process exit.

### 6.1 Action set (Fase 1, as implemented)

| action | params | result | DSH call |
|---|---|---|---|
| `ping` | — | `{dshVersion, pid}` | — |
| `listDefinitions` | — | `Definition[]` (spec §9.1) | `tools.getAll()` + `pluginManager.listPlugins()/listBundles()` |
| `addDefinition` | `AddDefinitionInput` (spec §9.2 / §9.2b) | `ChangeResult` | `pluginManager.installBundle(dir, {enabled:true})` |
| `removeDefinition` | `{bundleName}` | `ChangeResult` | `pluginManager.removeBundle(name)` (app-generated bundles only) |
| `setDefinitionEnabled` | `{entryId \| bundleName, enabled}` | `ChangeResult` | `setPluginEnabled(entryId, enabled)` / `setBundleEnabled(bundleName, enabled)` |
| `setDefinitionDefaultModel` | `{targetId, provider, model, reasoningEffort?}` | `ChangeResult` | always an override bundle, spec §9.3 |
| `selectChildModel` | `{childSessionId, provider, model, reasoningEffort?}` | `{selected: ModelSelection}` | `ctx.subagents.selectModel(childSessionId, selection, {kind:'user'}, signal)` |
| `interruptChild` | `{childSessionId}` | `{accepted:true}` | `ctx.subagents.interrupt(childSessionId, {kind:'user'})` |

Deviation from spec §8.1: `listModelRoutes` is **not implemented** in Fase 1. No
handler, no caller in `src/` or `src-tauri/`. Adding it later is an additive row here
and in `actions.js`.

Error codes returned by the bridge, as emitted in `dsh-bridge/control/*.js`:
`INVALID_REQUEST`, `UNAUTHORIZED`, `UNKNOWN_ACTION`, `INTERNAL` (socket layer);
`INVALID_INPUT`, `INVALID_KIND`, `INVALID_TOOL_NAME`, `DUPLICATE_SLUG`,
`DUPLICATE_TOOL_NAME`, `NOT_REMOVABLE`, `TARGET_NOT_FOUND`,
`PLUGIN_MANAGER_UNAVAILABLE`, `CONTROL_UNAVAILABLE`, `UNKNOWN` (definition and
subagent handlers); and the `ctx.subagents` codes mapped unchanged when they occur:
`CONTINUATION_UNAVAILABLE`, `PERSISTENCE_UNCONFIRMED`, `NOT_RESUMABLE`, `UNAUTHORIZED`,
`MODEL_ROUTE_NOT_ALLOWED`, `MODEL_UNAVAILABLE`, `LLM_PROVIDER_NOT_FOUND`.

### 6.2 Action set (Fase 2, additive)

Implemented in `dsh-bridge/control/external-model.js`. Live end-to-end verification is
incomplete; see the README "Known limitations" section.

| action | params | result | notes |
|---|---|---|---|
| `listExternalContinuable` | — | list of live runs on the two new providers | spec §10 |
| `externalModelSwitch` | `{runId, provider, model, graceMs?}` | `{outcome: 'switched'\|'hard-stopped'\|'failed', detail}` | spec §10.4 |

### 6.3 Client behavior (Rust `control_client.rs`)

- Socket missing, token missing/unreadable, or connect failure: control plane
  unavailable; the UI falls back to read-only.
- The client never retries and reads the token on every call. Callers pass the timeout
  and decide whether an action is safe to retry (spec §12.3: at most one retry per user
  action).
- `UNAUTHORIZED`: surfaced as "control plane rejected the request."
- No response after a request was sent: the outcome is **unknown**. The UI re-fetches
  `listDefinitions` / the snapshot instead of assuming success or failure.
