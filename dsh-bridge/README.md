# @local/agent-monitor-bridge

A DSH Host-only plugin bundle. It observes live DSH agent/subagent activity
and writes a derived JSON snapshot (with a heartbeat) to a local file, for
the standalone **Agent Monitoring** dashboard (`../src-tauri`, `../src`) to
read. See `docs/DETAIL.md` for behavior details and `../docs/CONTRACT.md`
(section 1) for the authoritative output schema.

## Contents

- `package.json` — bundle manifest (`@local/agent-monitor-bridge`, ESM,
  `dsh.bundle.patch`).
- `cordis.patch.yml` — Cordis insert patch that registers the plugin.
- `index.js` — the plugin itself (`inject`, `apply(ctx, config)`). Plain ESM,
  no build step, no external npm dependencies — only `node:fs`, `node:os`,
  `node:path`.
- `locale/en.json`, `locale/id.json` — plugin manager display strings.
- `icon.svg` — plugin icon.
- `docs/DETAIL.md` — longer behavior description (referenced by the locale
  `meta.detail` field).
- `test/` — `bun:test` suite with a mocked DSH `ctx`.

## Running the tests

Requires `bun` (tested with `/opt/homebrew/bin/bun`, v1.4.5). From the repo
root:

```sh
bun test dsh-bridge
```

or from this directory:

```sh
cd dsh-bridge && bun test
```

Tests use a fake `ctx` (event emitter + fake `agents`/`sessions`/`tools`
services) and set `DSH_AGENT_MONITOR_STATE_DIR` to a fresh temp directory per
test file, so they never touch the real `~/.dsh/agent-monitor` directory.

## Syntax / import check

```sh
bun build dsh-bridge/index.js --target=node --outfile=/tmp/bridge-check.js
```

or:

```sh
bun -e "await import('./dsh-bridge/index.js')"
```

## Installing into DSH

This bundle is **not** installed automatically. Install it into a DSH
profile (e.g. `desktop`) via the DSH `plugin_manager`'s `install_bundle`
with the absolute path to this `dsh-bridge/` directory. After installing,
`~/.dsh/agent-monitor/bridge-state.json` should appear and its
`heartbeatAt` should advance roughly once per second while DSH is running.
