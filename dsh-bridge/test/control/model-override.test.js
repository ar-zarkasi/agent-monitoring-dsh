import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { dispatchAction } from '../../control/actions.js';
import { fakeCtx, fakePluginManager, makeTempStateDir } from '../helpers.js';

const previousStateDir = process.env.DSH_AGENT_MONITOR_STATE_DIR;
let stateDir;
let generatedDir;

function createCtx(overrides = {}) {
  return fakeCtx({ pluginManager: fakePluginManager(), ...overrides });
}

beforeEach(() => {
  stateDir = makeTempStateDir();
  generatedDir = path.join(stateDir, 'generated-bundles');
  process.env.DSH_AGENT_MONITOR_STATE_DIR = stateDir;
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.DSH_AGENT_MONITOR_STATE_DIR;
  else process.env.DSH_AGENT_MONITOR_STATE_DIR = previousStateDir;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('setDefinitionDefaultModel', () => {
  test('foreign target gets an override bundle patched by id, installed last', async () => {
    const pm = fakePluginManager({
      listPlugins: mock(async () => [
        {
          id: 'tool-subagent-claude-cma',
          packageName: '@deepseek-ai/dsh-tool-subagent',
          bundleName: 'claude-subagent-profiles',
        },
      ]),
    });
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'setDefinitionDefaultModel', {
      targetId: 'tool-subagent-claude-cma',
      provider: 'wellflow',
      model: 'claude-haiku-5-5',
    });
    expect(res.ok).toBe(true);
    expect(pm.installBundle).toHaveBeenCalledWith(
      expect.stringContaining('override-tool-subagent-claude-cma'),
      { enabled: true },
    );
    const dir = path.join(generatedDir, 'override-tool-subagent-claude-cma');
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    expect(pkg.agentMonitor).toEqual({ ownedKind: 'override', targetId: 'tool-subagent-claude-cma' });
    const patch = fs.readFileSync(path.join(dir, 'cordis.patch.yml'), 'utf8');
    expect(patch).toBe(
      [
        '- id: tool-subagent-claude-cma',
        '  config:',
        '    agentOptions:',
        '      provider: wellflow',
        '      model: claude-haiku-5-5',
        '',
      ].join('\n'),
    );
    expect(patch).not.toContain('insert:');
    expect(pm.removeBundle).not.toHaveBeenCalled();
  });

  test('re-running against the same targetId regenerates (not duplicates) the override bundle', async () => {
    const pm = fakePluginManager({
      listPlugins: mock(async () => [{ id: 'tool-subagent-claude-cma', bundleName: 'claude-subagent-profiles' }]),
    });
    const { ctx } = createCtx({ pluginManager: pm });
    const base = { targetId: 'tool-subagent-claude-cma', provider: 'wellflow' };
    expect((await dispatchAction(ctx, 'setDefinitionDefaultModel', { ...base, model: 'model-a' })).ok).toBe(true);
    expect((await dispatchAction(ctx, 'setDefinitionDefaultModel', { ...base, model: 'model-b' })).ok).toBe(true);

    expect(fs.readdirSync(generatedDir)).toEqual(['override-tool-subagent-claude-cma']);
    const patch = fs.readFileSync(
      path.join(generatedDir, 'override-tool-subagent-claude-cma', 'cordis.patch.yml'),
      'utf8',
    );
    expect(patch).toContain('model: model-b');
    expect(patch).not.toContain('model-a');
  });

  test('app-generated target is rewritten in place without touching pluginManager', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const add = await dispatchAction(ctx, 'addDefinition', {
      kind: 'provider-tool',
      slug: 'claude-demo',
      toolName: 'subagent_claude_demo',
      model: { provider: 'wellflow', model: 'model-a' },
    });
    expect(add.ok).toBe(true);
    const dir = path.join(generatedDir, 'claude-demo');

    const pm2 = fakePluginManager({
      listPlugins: mock(async () => [
        { id: 'tool-subagent-claude-demo', bundleName: '@agent-monitor-generated/claude-demo', dir },
      ]),
    });
    const { ctx: ctx2 } = createCtx({ pluginManager: pm2 });
    const params = { targetId: 'tool-subagent-claude-demo', provider: 'wellflow', model: 'model-a' };
    const first = await dispatchAction(ctx2, 'setDefinitionDefaultModel', params);
    expect(first).toEqual({
      ok: true,
      result: expect.objectContaining({ changed: true, application: 'pending-hmr' }),
    });
    const second = await dispatchAction(ctx2, 'setDefinitionDefaultModel', { ...params, model: 'model-b' });
    expect(second.ok).toBe(true);

    const patch = fs.readFileSync(path.join(dir, 'cordis.patch.yml'), 'utf8');
    expect(patch.match(/agentOptions:/g)).toHaveLength(1);
    expect(patch).toContain('        agentOptions:\n          provider: wellflow\n          model: model-b\n');
    expect(patch).toContain('        model: model-b');
    expect(patch).not.toContain('model-a');
    expect(fs.existsSync(path.join(generatedDir, 'override-tool-subagent-claude-demo'))).toBe(false);
    expect(pm2.installBundle).not.toHaveBeenCalled();
  });

  test('rejects an invalid model before writing or installing anything', async () => {
    const pm = fakePluginManager({
      listPlugins: mock(async () => [{ id: 'tool-subagent-claude-cma', bundleName: 'claude-subagent-profiles' }]),
    });
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'setDefinitionDefaultModel', {
      targetId: 'tool-subagent-claude-cma',
      provider: 'wellflow',
      model: 'bad\nmodel: x',
    });
    expect(res).toEqual({ ok: false, error: { code: 'INVALID_INPUT', message: expect.any(String) } });
    expect(fs.existsSync(generatedDir)).toBe(false);
    expect(pm.installBundle).not.toHaveBeenCalled();
  });

  test('rejects a targetId that is not a plain row id, before any file write', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'setDefinitionDefaultModel', {
      targetId: '../escape',
      provider: 'wellflow',
      model: 'model-a',
    });
    expect(res).toEqual({ ok: false, error: { code: 'INVALID_INPUT', message: expect.any(String) } });
    expect(fs.existsSync(generatedDir)).toBe(false);
  });

  test('refuses an unknown targetId without installing anything', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'setDefinitionDefaultModel', {
      targetId: 'tool-subagent-missing',
      provider: 'wellflow',
      model: 'model-a',
    });
    expect(res).toEqual({ ok: false, error: { code: 'TARGET_NOT_FOUND', message: expect.any(String) } });
    expect(pm.installBundle).not.toHaveBeenCalled();
  });
});
