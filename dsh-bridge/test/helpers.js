// Shared fake DSH `ctx` for dsh-bridge tests.
//
// Mirrors just enough of the real DSH host surface (per docs/DSH-RUNTIME-NOTES.md)
// for index.js's `apply(ctx, config)` to run against: `ctx.on` (global event bus),
// `ctx.effect` (timer/cleanup registration), `ctx.get` (optional services),
// `ctx.agents`, `ctx.sessions`, `ctx.tools`.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'bun:test';

export function makeTempStateDir(prefix = 'agent-monitor-bridge-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function createFakeCtx({ tools = [], subagents = undefined, pluginManager = undefined } = {}) {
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

  if (subagents !== undefined) {
    servicesByName.set('subagents', subagents);
    ctx.subagents = subagents;
  }
  if (pluginManager !== undefined) {
    servicesByName.set('pluginManager', pluginManager);
    ctx.pluginManager = pluginManager;
  }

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

/** Alias used by the control-plane tests. */
export const fakeCtx = createFakeCtx;
export const tmpStateDir = makeTempStateDir;

/**
 * Build a fake DSH `pluginManager` service with mock-style methods. Tests can
 * override individual methods (e.g. `listPlugins`) while keeping the rest as
 * callable mocks; every mutation returns a ChangeResult-shaped object.
 */
export function fakePluginManager(overrides = {}) {
  return {
    installBundle: mock(async (spec, options) => ({
      changed: true,
      application: 'applied',
      stage: 'install',
      target: spec,
      enabled: options?.enabled ?? true,
      bundle: spec,
    })),
    removeBundle: mock(async (name) => ({
      changed: true,
      application: 'applied',
      stage: 'remove',
      target: name,
    })),
    setBundleEnabled: mock(async (name, enabled) => ({
      changed: true,
      application: 'applied',
      stage: 'enable',
      target: name,
      enabled,
    })),
    setPluginEnabled: mock(async (id, enabled) => ({
      changed: true,
      application: 'applied',
      stage: 'enable',
      target: id,
      enabled,
    })),
    listPlugins: mock(async () => []),
    listBundles: mock(async () => []),
    ...overrides,
  };
}

/**
 * Send one NDJSON request to a control socket and resolve with the parsed
 * response line. Retries the connect briefly so callers can start a server
 * and send immediately without waiting on the listen callback.
 */
export function sendRequest(socketPath, request, { timeoutMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;

  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect({ path: socketPath });
      let buffer = '';
      let settled = false;

      const timer = setTimeout(() => {
        finish(new Error(`sendRequest timed out after ${timeoutMs}ms`));
      }, Math.max(1, deadline - Date.now()));

      function finish(err, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        if (err) reject(err);
        else resolve(value);
      }

      socket.setEncoding('utf8');
      socket.on('connect', () => {
        socket.write(`${JSON.stringify(request)}\n`);
      });
      socket.on('data', (chunk) => {
        buffer += chunk;
        const nl = buffer.indexOf('\n');
        if (nl !== -1) {
          try {
            finish(null, JSON.parse(buffer.slice(0, nl)));
          } catch (err) {
            finish(err);
          }
        }
      });
      socket.on('end', () => {
        if (settled) return;
        const line = buffer.trim();
        if (!line) {
          finish(new Error('sendRequest: connection ended without a response'));
          return;
        }
        try {
          finish(null, JSON.parse(line));
        } catch (err) {
          finish(err);
        }
      });
      socket.on('error', (err) => {
        if (settled) return;
        if ((err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED') && Date.now() < deadline) {
          settled = true;
          clearTimeout(timer);
          try {
            socket.destroy();
          } catch {
            // ignore
          }
          setTimeout(attempt, 10);
          return;
        }
        finish(err);
      });
    };

    attempt();
  });
}
