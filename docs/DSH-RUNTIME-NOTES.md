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

## Control-plane call shapes (Fase 1)

Shapes taken from the DSH 0.4.0-rc.2 package READMEs (`dsh-subagent` "child-model
choices", `dsh-agent-preset-registry`, `dsh-tool-subagent`) as recorded in the spec §8–§12
and the spike findings. The DSH source checkout used earlier (`/tmp/dsh-src`) is gone, so
these were not re-read in Task 10. Re-verify against any newer DSH before changing them.
Each call is in `dsh-bridge/control/` and is covered by `bun test dsh-bridge` through a
fake `ctx` only. No live-profile run is recorded here (see the Task 10 report).

Service resolution (`definitions.js` `getPluginManager`, `child-model.js` `resolveSubagents`):
`ctx.get('pluginManager') ?? ctx.pluginManager`, and `ctx.get('subagents') ?? ctx.subagents`.

| Bridge call | DSH call shape used | Notes |
|---|---|---|
| list rows (`listDefinitions`) | `pluginManager.listPlugins()` → rows with `entryId`/`patchId`/`id`, `enabled`, `moduleName`, `agentMonitor`; `pluginManager.listBundles()` → `{name, enabled, removable, rows[]}` | Both are optional. Failures degrade to tool-derived rows. |
| `addDefinition` | `pluginManager.installBundle(dir, {enabled: true})` | `dir` is a generated bundle under `$(stateDir)/generated-bundles/`. Returns a `ChangeResult`. |
| `removeDefinition` | `pluginManager.removeBundle(bundleName)` | Only for bundles whose own `package.json` marker `agentMonitor.ownedKind` is `definition` or `app-generated`. Override bundles and foreign bundles get `NOT_REMOVABLE`. Checked bridge-side. |
| `setDefinitionEnabled` | `pluginManager.setPluginEnabled(entryId, enabled)` or `setBundleEnabled(bundleName, enabled)` | Direct toggle. No bundle rewrite. |
| `setDefinitionDefaultModel` | `installBundle(overrideDir, {enabled: true})`, where the override's `cordis.patch.yml` is `- id: <targetId>` plus `config.agentOptions` | Always an override bundle, even for app-generated targets. Spike 1: DSH does not recompose a bundle whose patch was rewritten on disk. |
| `selectChildModel` | `ctx.subagents.selectModel(childSessionId, {provider, model, reasoningEffort?}, {kind: 'user'}, signal)` | Applies to the next turn only; in-flight steps keep the old model. The bridge aborts the call via `signal` after `SELECT_TIMEOUT_MS` (10 s). Errors come back as `SubagentErrorCode`s. |
| `interruptChild` | `ctx.subagents.interrupt(childSessionId, {kind: 'user'})` | Called synchronously and not awaited. See the concern below. |

Restart semantics: `installBundle` and `removeBundle` can return `restart-required`
(`restartReason`). The bridge passes this through unchanged. The UI must not claim the
change is live. The `preset-create-tool` path writes two rows (`preset-<slug>` and
`tool-subagent-<slug>`) under one insert, so the new tool exists only after that install
is applied, which on a restart-required result means after a DSH restart.

Known concern (open): `interruptChild` does not await `ctx.subagents.interrupt`. If DSH
returns a rejected promise, the rejection is unhandled and the caller still gets
`{accepted: true}`. Verify the DSH return type before relying on the error mapping.

## Fase 2 runtime findings (2026-12-30, DSH 0.4.0-rc.2)

Recorded from the spikes in `dsh-bridge/spikes/`. Only the items marked live were run
against a real service.

- **HMR does not recompose a rewritten bundle patch.** `dsh-hmr` watches only the profile
  manifest, the profile's own `cordis.patch.yml`, the home `cordis.patch.yml`, and `--patch`
  overlays. A bundle's own patch file, edited on disk, is not re-read until a
  `pluginManager` operation or a profile recomposition. This is why definition and model
  changes always go through an override bundle plus `installBundle`.
- **Codex per-turn model override (live).** `turn/start` on an existing `threadId` accepts
  `model` (schema: "Override the model for this turn and subsequent turns"). A turn that
  sets the model switches the thread's model. A later turn that omits `model` keeps the new
  one. No `thread/settings/updated` notification is emitted; check the model with
  `thread/read`.
- **Claude streaming `setModel()` / `interrupt()` (live verified).** Re-run with
  `CLAUDE_CONFIG_DIR=~/.claude-profiles/personal`, `CLAUDE_MODEL_A=claude-haiku-5-5`,
  `CLAUDE_MODEL_B=claude-sonnet-5`: turn 1 `ALPHA` on haiku, `setModel()` accepted and
  next `system/init` reported `claude-sonnet-5`, turn 2 `BETA` on sonnet; `interrupt()`
  resolved with `{still_queued:[]}` while the Query survived; turn 3 after interruption
  returned `RECOVERED`. Verdict: setModelSwitched=true, processSurvivedInterrupt=true,
  subsequentMessageWorked=true. (`claude-sonnet-4-5` was rejected by this account; use
  account-valid ids like `claude-sonnet-5`.)
- **Process lifetime.** A live held-open `Query` stayed alive across `interrupt()` and
  `setModel()`; the DSH wrapper terminates it only through the SDK's `kill()` path.
- **End-to-end continuable providers (live verified).** `dsh-provider-claude-continuable`
  and `dsh-provider-codex-continuable` were loaded through the desktop profile after
  installing them, and switched through the bridge control socket:
  - Claude: `externalModelSwitch` during a `sleep` returned `outcome: switched` at a
    natural boundary for one run (`CLAUDE_SWITCHED_OK` observed), and `outcome:
    hard-stopped` for another; the hard-stopped run continued on `claude-sonnet-5` and
    completed `CLAUDE_DONE_OK`. (The first live attempt exposed and fixed a provider bug:
    intentional interrupt results were treated as failures and no continuation prompt was
    pushed after `setModel`.)
  - Codex: `externalModelSwitch` during a `sleep` returned `outcome: hard-stopped`;
    the provider continued the same run and the parent received `CODEX_DONE_OK` once.
