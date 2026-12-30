// Shared fake DSH `ctx` for dsh-bridge tests.
//
// Mirrors just enough of the real DSH host surface (per docs/DSH-RUNTIME-NOTES.md)
// for index.js's `apply(ctx, config)` to run against: `ctx.on` (global event bus),
// `ctx.effect` (timer/cleanup registration), `ctx.get` (optional services),
// `ctx.agents`, `ctx.sessions`, `ctx.tools`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function makeTempStateDir(prefix = 'agent-monitor-bridge-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function createFakeCtx({ tools = [] } = {}) {
  const handlers = new Map();
  const effectCleanups = [];
  const agentsById = new Map();
  const sessionsById = new Map();
  const servicesByName = new Map();

  const ctx = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
      return () => {
        const list = handlers.get(event);
        if (!list) return;
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    emit(event, ...args) {
      for (const h of handlers.get(event) ?? []) h(...args);
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
      return cleanup;
    },
    get(name) {
      return servicesByName.get(name);
    },
    agents: {
      list: () => [...agentsById.values()],
      get: (id) => agentsById.get(id),
    },
    sessions: {
      get: (id) => sessionsById.get(id),
    },
    tools: {
      getAll: () => tools,
    },
    logger: { warn: () => {}, error: () => {} },
  };

  return {
    ctx,
    agentsById,
    sessionsById,
    servicesByName,
    dispose() {
      for (const cleanup of effectCleanups.splice(0)) {
        try {
          cleanup();
        } catch {
          // ignore cleanup errors in tests
        }
      }
    },
  };
}

/** Build a fake root (lead) Agent + Session pair. */
export function makeRootAgent(id, { status = 'idle', cwd = '/tmp/project', model = null, agentPreset = null } = {}) {
  return {
    id,
    status,
    model: { current: () => model },
    session: {
      header: { id: `session-${id}`, cwd, origin: 'root', agentPreset },
    },
  };
}

/** Build a fake subagent child Agent + Session pair. */
export function makeChildAgent(id, { status = 'running', model = null, agentPreset = null } = {}) {
  return {
    id,
    status,
    model: { current: () => model },
    session: {
      header: { id: `session-${id}`, origin: 'subagent', agentPreset },
    },
  };
}

export function toolCallEvent(name, args) {
  return { type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-1', name, arguments: JSON.stringify(args) } };
}

export async function flushDebounce(ms = 160) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
