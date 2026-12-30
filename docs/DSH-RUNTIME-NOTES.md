# DSH runtime notes for the bridge plugin (0.4.0-rc.2 Desktop)

Facts verified against the running installation on 2026-12-30. Re-check with
`cordis_inspect` or the installed package sources if something differs.

- DSH Desktop host process: `/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness`
  (pid observed 71056), profile `desktop` at `~/.dsh/profiles/desktop`.
- Installed app sources live inside the ASAR:
  `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/`.
  Use `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" -e "..."` to read files in the ASAR.
- A local non-ASAR mirror of the two subagent providers exists at
  `~/.dsh/profiles/desktop/node_modules/@deepseek-ai/dsh-subagent-{claude-code,codex}`.

## Plugin bundle shape

A Host-only bundle in this repo (`dsh-bridge/`) is a package with:

```json
{
  "name": "@local/agent-monitor-bridge",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./index.js", "./locale/*.json": "./locale/*.json", "./icon": "./icon.svg" },
  "files": ["index.js", "cordis.patch.yml", "locale/*.json", "docs", "icon.svg"],
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

`cordis.patch.yml`:

```yaml
- insert:
    - id: agent-monitor-bridge
      name: '@local/agent-monitor-bridge'
```

`index.js` exports `export const inject = [...]`, `export function apply(ctx, config) {}`.
Use `ctx.effect(() => { ... return cleanup }, 'label')` for timers/routes; `ctx.on(...)`
listeners are fiber-scoped. Write files with `node:fs` / `node:path` / `node:os`
(ESM imports from the DSH host process are fine).

## Services used by the bridge

- `ctx.agents.list()` → live `Agent[]` (root and subagent children). Each has `id`,
  `status` (getter: `'idle' | 'running'`), `session` (Session with `header`),
  `model.current()` → `{ provider, model, reasoningEffort? } | undefined`.
- `ctx.sessions.get(id)` → live Session; `session.header` = `{ id, createdAt, cwd,
  parentSession?, origin?, delegationDepth?, agentPreset?, ... }`.
  Subagent children have `header.origin === 'subagent'` (or `parentSession` set).
- `ctx.tools.getAll()` → root tool definitions `{ name, description, parameters, ... }`.
  The concrete subagent tool set is whatever the DSH profile configures (for example
  `subagent_claude_<profile>`, `subagent_codex`, and specialist tool names such as
  `subagent_go_engineer`). Do not hardcode a user's profile names; discover the lanes
  from this catalog.
- `ctx.get('sessionTitle')?.get?.(session)` → title snapshot `{ title }` if available.
- Optional `ctx.subagents.getProvider(name)`, `ctx.subagents.listDescendants(rootId)`.

## Events (listen from plugin root; pass `{ global: true }` for scoped events)

```js
ctx.on('agent/created', ({ agent, source }) => {}, { global: true })
ctx.on('agent/disposed', ({ agent }) => {}, { global: true })
ctx.on('agent/status', ({ agent, status }) => {}, { global: true })   // status: 'idle' | 'running'
ctx.on('agent/error', ({ agent, turn, step, error }) => {}, { global: true })
ctx.on('subagent/start', (info) => {}, { global: true })
// info = { runId, provider, parentSessionId, id, local }
ctx.on('subagent/end', (info) => {}, { global: true })
// info = { runId, provider, parentSessionId, id, local, stopReason, lastAssistantMessage? }
// stopReason: 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'
ctx.on('subagent/provider-added', (provider) => {}, { global: true })
// provider = { name, ... } (or a provider name string) for a registered subagent provider
ctx.on('subagent/provider-removed', (name) => {}, { global: true })
ctx.on('session/event', (session, event) => {}, { global: true })
// event.type === 'tool/call' → event.data = { turn, step, callId, name, arguments } (arguments: JSON string)
```

Tool-call arguments for every subagent tool include `description`, `prompt`, optional
`name`, and for DSH-native specialists optional `provider`, `model`, `reasoning_effort`.
`description` is the human task title shown in the UI.

Session title: use the `sessionTitle` service if present; otherwise omit (`title: null`)
rather than scanning large logs.

## Lane mapping quick reference

- worker provider names in `subagent/start`:
  - `claude-<profile>` (from `dsh-subagent-claude-code` instances configured with
    `providerName`; the actual profile names come from the user's DSH profile and
    must stay dynamic).
  - `codex` (from `dsh-subagent-codex`).
  - `spawn` (from `dsh-subagent-spawn-in-process`) — lane from child session
    `header.agentPreset` (`go-engineer`, `go-engineer-2`, `laravel-agent`,
    `laravel-agent-2`, `vue-engineer`, `yii2-agent`).
  - `fork` (fork provider) — lane `fork`.
- `ctx.tools.getAll()` is the catalog source; derive ids exactly as described in
  `CONTRACT.md`.

## Installing/verifying during development

The lead installs the bundle into the DSH profile via the DSH `plugin_manager`
(`install_bundle` with the absolute `dsh-bridge/` path). After that the state file
`~/.dsh/agent-monitor/bridge-state.json` must appear and update its `heartbeatAt` every
second while DSH is running. The bridge file can be syntax-checked with `bun build --target=node`
or `bun test` using a mocked `ctx` without installing.
