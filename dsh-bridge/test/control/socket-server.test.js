import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { dispatchAction } from '../../control/actions.js';
import { startControlServer } from '../../control/socket-server.js';
import { computeLaneIdFromToolName } from '../../index.js';
import { fakeCtx, sendRequest, tmpStateDir } from '../helpers.js';

const dirs = [];
const servers = [];
const previousVersion = process.env.DSH_CLIENT_VERSION;

function start(ctx) {
  const dir = tmpStateDir();
  dirs.push(dir);
  const server = startControlServer(ctx, { stateDir: dir });
  servers.push(server);
  return {
    dir,
    server,
    token: fs.readFileSync(path.join(dir, 'control-token'), 'utf8'),
    socket: path.join(dir, 'control.sock'),
  };
}

function sendRawLine(socketPath, line) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: socketPath });
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(line));
    socket.on('data', (chunk) => {
      buffer += chunk;
      const nl = buffer.indexOf('\n');
      if (nl !== -1) {
        socket.destroy();
        try {
          resolve(JSON.parse(buffer.slice(0, nl)));
        } catch (err) {
          reject(err);
        }
      }
    });
    socket.on('error', reject);
  });
}

function auditEntries(dir) {
  const raw = fs.readFileSync(path.join(dir, 'control-audit.log'), 'utf8');
  return raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

afterEach(() => {
  for (const server of servers.splice(0)) {
    try {
      server.close();
    } catch {
      // ignore cleanup errors in tests
    }
  }
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (previousVersion === undefined) delete process.env.DSH_CLIENT_VERSION;
  else process.env.DSH_CLIENT_VERSION = previousVersion;
});

describe('control socket', () => {
  test('writes a 0600 token file and a 0600 socket that accepts a valid-token ping', async () => {
    process.env.DSH_CLIENT_VERSION = '0.4.0-rc.2';
    const ctx = fakeCtx({ tools: [], subagents: undefined, pluginManager: undefined }).ctx;
    const { dir, token, socket } = start(ctx);

    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.statSync(path.join(dir, 'control-token')).mode & 0o777).toBe(0o600);

    const res = await sendRequest(socket, { id: 'req-1', token, action: 'ping', params: {} });
    expect(res).toEqual({
      id: 'req-1',
      ok: true,
      result: { dshVersion: '0.4.0-rc.2', pid: process.pid },
    });
    expect(fs.statSync(socket).mode & 0o777).toBe(0o600);
  });

  test('rejects a request with a wrong token without executing it', async () => {
    const fake = fakeCtx({ tools: [] });
    let executed = false;
    fake.ctx.tools.getAll = () => {
      executed = true;
      return [{ name: 'subagent_demo' }];
    };
    const { dir, socket } = start(fake.ctx);

    const res = await sendRequest(socket, {
      id: 'req-2',
      token: '0'.repeat(64),
      action: 'listDefinitions',
      params: { leak: 'TOP-SECRET-PARAM' },
    });

    expect(res).toEqual({
      id: 'req-2',
      ok: false,
      error: { code: 'UNAUTHORIZED', message: expect.any(String) },
    });
    expect(executed).toBe(false);

    const entries = auditEntries(dir);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: 'listDefinitions', ok: false, errorCode: 'UNAUTHORIZED' });
    expect(Object.keys(entries[0]).sort()).toEqual(['action', 'at', 'errorCode', 'ok']);
    expect(fs.readFileSync(path.join(dir, 'control-audit.log'), 'utf8')).not.toContain('TOP-SECRET-PARAM');
  });

  test('also rejects a token of a different length or a missing token', async () => {
    const { socket } = start(fakeCtx({ tools: [] }).ctx);

    const shortRes = await sendRequest(socket, { id: 'len-1', token: 'short', action: 'ping', params: {} });
    expect(shortRes).toEqual({
      id: 'len-1',
      ok: false,
      error: { code: 'UNAUTHORIZED', message: expect.any(String) },
    });

    const missingRes = await sendRequest(socket, { id: 'len-2', action: 'ping', params: {} });
    expect(missingRes).toEqual({
      id: 'len-2',
      ok: false,
      error: { code: 'UNAUTHORIZED', message: expect.any(String) },
    });
  });

  test('audit log has exactly {at, action, ok, errorCode?} and never the token or params', async () => {
    const { dir, token, socket } = start(fakeCtx({ tools: [] }).ctx);

    await sendRequest(socket, {
      id: 'a',
      token,
      action: 'ping',
      params: { secret: 'DO-NOT-LOG' },
    });
    const failed = await sendRequest(socket, {
      id: 'b',
      token,
      action: 'noSuchAction',
      params: { secret: 'DO-NOT-LOG-EITHER' },
    });
    expect(failed).toEqual({
      id: 'b',
      ok: false,
      error: { code: 'UNKNOWN_ACTION', message: expect.any(String) },
    });

    const entries = auditEntries(dir);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ action: 'ping', ok: true });
    expect(Object.keys(entries[0]).sort()).toEqual(['action', 'at', 'ok']);
    expect(entries[1]).toMatchObject({ action: null, ok: false, errorCode: 'UNKNOWN_ACTION' });
    expect(Object.keys(entries[1]).sort()).toEqual(['action', 'at', 'errorCode', 'ok']);
    expect(typeof entries[0].at).toBe('number');

    const raw = fs.readFileSync(path.join(dir, 'control-audit.log'), 'utf8');
    expect(raw).not.toContain(token);
    expect(raw).not.toContain('DO-NOT-LOG');
  });

  test('malformed input becomes INVALID_REQUEST and the server keeps serving', async () => {
    const { dir, token, socket } = start(fakeCtx({ tools: [] }).ctx);

    const res = await sendRawLine(socket, '{not json}\n');
    expect(res).toEqual({
      id: null,
      ok: false,
      error: { code: 'INVALID_REQUEST', message: expect.any(String) },
    });

    const ping = await sendRequest(socket, { id: 'after-bad', token, action: 'ping', params: {} });
    expect(ping.ok).toBe(true);
    expect(auditEntries(dir).map((entry) => entry.errorCode ?? null)).toEqual(['INVALID_REQUEST', null]);
  });

  test('handler errors become INTERNAL and do not crash the server', async () => {
    const fake = fakeCtx({ tools: [] });
    fake.ctx.tools.getAll = () => {
      throw new Error('boom');
    };
    const { dir, token, socket } = start(fake.ctx);

    const res = await sendRequest(socket, {
      id: 'err-1',
      token,
      action: 'listDefinitions',
      params: {},
    });
    expect(res).toEqual({
      id: 'err-1',
      ok: false,
      error: { code: 'INTERNAL', message: 'boom' },
    });

    const ping = await sendRequest(socket, { id: 'err-2', token, action: 'ping', params: {} });
    expect(ping.ok).toBe(true);
    expect(auditEntries(dir)[0]).toMatchObject({
      action: 'listDefinitions',
      ok: false,
      errorCode: 'INTERNAL',
    });
  });

  test('replaces a stale socket file and rotates the token on restart', async () => {
    const dir = tmpStateDir();
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'control.sock'), '');
    const { ctx } = fakeCtx({ tools: [] });

    const first = startControlServer(ctx, { stateDir: dir });
    servers.push(first);
    const token1 = fs.readFileSync(path.join(dir, 'control-token'), 'utf8');
    const socket = path.join(dir, 'control.sock');
    const res1 = await sendRequest(socket, { id: 's1', token: token1, action: 'ping', params: {} });
    expect(res1.ok).toBe(true);

    const second = startControlServer(ctx, { stateDir: dir });
    servers.push(second);
    const token2 = fs.readFileSync(path.join(dir, 'control-token'), 'utf8');
    expect(token2).toMatch(/^[0-9a-f]{64}$/);
    expect(token2).not.toBe(token1);

    const oldRes = await sendRequest(socket, { id: 's2', token: token1, action: 'ping', params: {} });
    expect(oldRes.ok).toBe(false);
    expect(oldRes.error.code).toBe('UNAUTHORIZED');

    const newRes = await sendRequest(socket, { id: 's3', token: token2, action: 'ping', params: {} });
    expect(newRes.ok).toBe(true);
  });

  test('a newer instance taking over the socket path survives the older instance closing', async () => {
    const dir = tmpStateDir();
    dirs.push(dir);
    const { ctx } = fakeCtx({ tools: [] });
    const socket = path.join(dir, 'control.sock');

    const older = startControlServer(ctx, { stateDir: dir });
    servers.push(older);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const newer = startControlServer(ctx, { stateDir: dir });
    servers.push(newer);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const token = fs.readFileSync(path.join(dir, 'control-token'), 'utf8');

    older.close();
    expect(fs.existsSync(socket)).toBe(true);
    const res = await sendRequest(socket, { id: 'takeover', token, action: 'ping', params: {} });
    expect(res.ok).toBe(true);
  });

  test('audit log never records an unknown action string verbatim', async () => {
    const { dir, token, socket } = start(fakeCtx({ tools: [] }).ctx);

    await sendRequest(socket, { id: 'x', token, action: 'ATTACKER-CHOSEN-NAME'.repeat(50), params: {} });

    const raw = fs.readFileSync(path.join(dir, 'control-audit.log'), 'utf8');
    expect(raw).not.toContain('ATTACKER-CHOSEN-NAME');
    expect(auditEntries(dir)[0]).toMatchObject({ action: null, ok: false, errorCode: 'UNKNOWN_ACTION' });
  });

  test('close() removes the socket file and is idempotent', async () => {
    const { server, socket } = start(fakeCtx({ tools: [] }).ctx);
    expect(fs.existsSync(socket)).toBe(true);
    server.close();
    expect(fs.existsSync(socket)).toBe(false);
    expect(() => server.close()).not.toThrow();
  });
});

describe('actions', () => {
  test('ping returns dshVersion (null when unset) and pid; unknown actions are structured errors', async () => {
    delete process.env.DSH_CLIENT_VERSION;
    const { ctx } = fakeCtx({ tools: [] });

    expect(await dispatchAction(ctx, 'ping', {})).toEqual({
      ok: true,
      result: { dshVersion: null, pid: process.pid },
    });
    expect(await dispatchAction(ctx, 'nope', {})).toEqual({
      ok: false,
      error: { code: 'UNKNOWN_ACTION', message: expect.any(String) },
    });
    expect(await dispatchAction(ctx, 'toString', {})).toEqual({
      ok: false,
      error: { code: 'UNKNOWN_ACTION', message: expect.any(String) },
    });
  });

  test('listDefinitions degrades to tool-derived rows when pluginManager is unavailable', async () => {
    const { ctx } = fakeCtx({
      tools: [
        { name: 'subagent_go_engineer' },
        { name: 'subagent_claude_cma' },
        { name: 'read_file' },
        { name: 'subagent' },
      ],
    });

    const res = await dispatchAction(ctx, 'listDefinitions', {});
    expect(res.ok).toBe(true);
    const rows = res.result;
    expect(rows.map((row) => row.toolName)).toEqual([
      'subagent_go_engineer',
      'subagent_claude_cma',
      'subagent',
    ]);
    for (const row of rows) {
      expect(row).toEqual({
        id: expect.any(String),
        entryId: null,
        kind: 'other',
        toolName: expect.any(String),
        laneId: expect.any(String),
        providerName: null,
        presetId: null,
        model: null,
        bundleName: null,
        owned: 'foreign',
        enabled: true,
        removable: false,
      });
    }
    expect(rows[0]).toMatchObject({ toolName: 'subagent_go_engineer', laneId: 'go-engineer' });
    expect(rows[2]).toMatchObject({ toolName: 'subagent', laneId: 'subagent' });
    expect(computeLaneIdFromToolName('subagent_go_engineer')).toBe('go-engineer');
  });

  test('listDefinitions cross-references pluginManager listPlugins/listBundles for bundleName/owned/enabled', async () => {
    const pluginManager = {
      listPlugins: async () => [
        {
          entryId: 'include:tool-subagent-go-engineer',
          moduleName: '@deepseek-ai/dsh-tool-subagent',
          enabled: true,
          fiberPhase: 'active',
          patchId: 'tool-subagent-go-engineer',
          agentMonitor: { ownedKind: 'definition', targetId: 'go-engineer' },
        },
        {
          entryId: 'include:tool-subagent-claude-cma',
          moduleName: '@deepseek-ai/dsh-tool-subagent',
          enabled: false,
          fiberPhase: null,
          patchId: 'tool-subagent-claude-cma',
        },
      ],
      listBundles: async () => [
        {
          name: '@agent-monitor-generated/go-engineer',
          enabled: true,
          removable: true,
          rows: [
            {
              rowId: 'tool-subagent-go-engineer',
              moduleName: '@deepseek-ai/dsh-tool-subagent',
              entryId: 'tool-subagent-go-engineer',
            },
          ],
        },
        {
          name: 'claude-subagent-profiles',
          enabled: true,
          removable: true,
          rows: [
            {
              rowId: 'tool-subagent-claude-cma',
              moduleName: '@deepseek-ai/dsh-tool-subagent',
              entryId: 'tool-subagent-claude-cma',
            },
          ],
        },
      ],
    };
    const { ctx } = fakeCtx({
      tools: [{ name: 'subagent_go_engineer' }, { name: 'subagent_claude_cma' }],
      pluginManager,
    });

    const res = await dispatchAction(ctx, 'listDefinitions', {});
    expect(res.ok).toBe(true);
    expect(res.result).toEqual([
      {
        id: 'tool-subagent-go-engineer',
        entryId: 'include:tool-subagent-go-engineer',
        kind: 'other',
        toolName: 'subagent_go_engineer',
        laneId: 'go-engineer',
        providerName: null,
        presetId: null,
        model: null,
        bundleName: '@agent-monitor-generated/go-engineer',
        owned: 'app-generated',
        enabled: true,
        removable: true,
      },
      {
        id: 'tool-subagent-claude-cma',
        entryId: 'include:tool-subagent-claude-cma',
        kind: 'other',
        toolName: 'subagent_claude_cma',
        laneId: 'claude-cma',
        providerName: null,
        presetId: null,
        model: null,
        bundleName: 'claude-subagent-profiles',
        owned: 'foreign',
        enabled: false,
        removable: false,
      },
    ]);
  });

  test('listDefinitions tolerates the flat plugin shape used by later tasks and failing pluginManager calls', async () => {
    const flat = fakeCtx({
      tools: [{ name: 'subagent_claude_cma' }],
      pluginManager: {
        listPlugins: async () => [
          {
            id: 'tool-subagent-claude-cma',
            bundleName: 'claude-subagent-profiles',
            enabled: true,
            agentMonitor: { ownedKind: 'override' },
          },
        ],
        listBundles: async () => [],
      },
    });
    const flatRes = await dispatchAction(flat.ctx, 'listDefinitions', {});
    expect(flatRes.ok).toBe(true);
    expect(flatRes.result[0]).toMatchObject({
      id: 'tool-subagent-claude-cma',
      bundleName: 'claude-subagent-profiles',
      owned: 'app-override',
      enabled: true,
      removable: false,
    });

    const failing = fakeCtx({
      tools: [{ name: 'subagent_claude_cma' }],
      pluginManager: {
        listPlugins: async () => {
          throw new Error('manager unavailable');
        },
        listBundles: async () => {
          throw new Error('manager unavailable');
        },
      },
    });
    const failRes = await dispatchAction(failing.ctx, 'listDefinitions', {});
    expect(failRes.ok).toBe(true);
    expect(failRes.result[0]).toMatchObject({
      bundleName: null,
      owned: 'foreign',
      enabled: true,
      removable: false,
    });
  });
});
