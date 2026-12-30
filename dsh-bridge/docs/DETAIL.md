# Agent Monitor Bridge — detail

This plugin is a **one-way, read-only observer**. It does not change how DSH
runs agents, does not append anything to session logs, and does not expose
credentials or full prompt text. It exists purely so that the separate
**Agent Monitoring** desktop app (a Tauri application, not part of DSH) can
show, outside of DSH, which agents and subagents are currently working, idle,
or in error.

## What it does

- Watches `agent/created`, `agent/disposed`, `agent/status`, `agent/error` for
  the root (lead) session(s) and every `subagent/start` / `subagent/end` /
  `subagent/provider-added` / `subagent/provider-removed` event, plus
  `session/event` `tool/call` entries for subagent tool calls (to capture a
  short task title).
- Builds an in-memory snapshot: the lead session(s) and one "lane" per
  subagent/specialist tool discovered from the DSH tool catalog (whatever
  providers the DSH profile configures, such as `claude-<profile>`, `codex`,
  and specialist presets), plus the generic Fork and Subagent tools.
- Writes that snapshot as JSON to:
  - `$DSH_AGENT_MONITOR_STATE_DIR/bridge-state.json` when that environment
    variable is set (used by tests and by the dashboard's dev wizard), or
  - `~/.dsh/agent-monitor/bridge-state.json` otherwise.
- Writes atomically (temp file + rename) and sets file mode `0600` on
  filesystems that support it.
- Rewrites the file at least once per second (heartbeat) and immediately
  (debounced ~100ms) after a lifecycle event, so a consumer can tell DSH is
  alive by checking `heartbeatAt` is recent.
- Captures a subagent's model from its tool-call arguments when supplied.
  Otherwise, reads the live child agent's current model at start, retries
  missing models before every snapshot write (including heartbeats), and
  tries once more at end. Child models require non-empty provider and model
  strings; optional string `reasoningEffort` is retained. Captured models
  are preserved in recent runs after the child is disposed and are never
  overwritten by later lookups.

## What it never does

- Never writes credentials, API keys, or full prompt bodies to disk. Task
  titles are short labels (the subagent tool call's `description` argument,
  or a short prefix of the prompt), capped at 120 characters; error messages
  are capped at 300 characters.
- Never mutates DSH state, sessions, or tool behavior — it only reads from
  `ctx.agents`, `ctx.sessions`, `ctx.tools`, and optionally
  `ctx.get('sessionTitle')`.
- Never crashes the DSH host: every event handler and service call is wrapped
  so a single malformed event cannot take down the bridge or DSH itself.

## Output schema

See `docs/CONTRACT.md` (section 1) in the `agent-monitoring` repository for
the authoritative field-by-field schema. In short, the file contains
`schemaVersion`, `source`, `instanceId`, `dshVersion`, `pid`, `startedAt`,
`heartbeatAt`, a `lead` object (root sessions), a `lanes` array (one entry
per subagent/specialist lane with active + recent runs), and a convenience
`summary`.

## Configuration

No configuration is required. `DSH_AGENT_MONITOR_STATE_DIR` may be set to
redirect the output directory (primarily for tests/dev); it is not a DSH
plugin config option, just a process environment variable.

## Installation

This bundle is installed into a DSH profile by the DSH `plugin_manager`
(`install_bundle` with the absolute path to this `dsh-bridge/` directory). It
is not installed automatically by this repository's build.
