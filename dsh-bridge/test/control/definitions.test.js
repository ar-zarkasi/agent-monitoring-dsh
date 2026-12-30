import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { dispatchAction } from '../../control/actions.js';
import {
  fakeCtx,
  fakePluginManager,
  makeTempStateDir,
} from '../helpers.js';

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

describe('addDefinition', () => {
  test('rejects an invalid slug before writing any file', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'addDefinition', {
      kind: 'provider-tool',
      slug: 'lead',
      toolName: 'subagent_lead',
    });
    expect(res).toEqual({
      ok: false,
      error: { code: 'INVALID_SLUG', message: expect.any(String) },
    });
    expect(fs.existsSync(generatedDir)).toBe(false);
    expect(pm.installBundle).not.toHaveBeenCalled();
  });

  test('generates a provider-tool bundle with the app-generated marker and installs it', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'addDefinition', {
      kind: 'provider-tool',
      slug: 'claude-demo',
      toolName: 'subagent_claude_demo',
      claudeConfigDir: '/tmp/demo',
      permissionMode: 'auto',
    });
    expect(res.ok).toBe(true);
    expect(pm.installBundle).toHaveBeenCalledWith(
      expect.stringContaining('claude-demo'),
      { enabled: true },
    );
    const dir = path.join(generatedDir, 'claude-demo');
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    expect(pkg.agentMonitor).toEqual({ ownedKind: 'definition', targetId: 'claude-demo' });
    expect(pkg.name).toBe('@agent-monitor-generated/claude-demo');
    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe('module');
    expect(pkg.dsh).toEqual({ bundle: { patch: './cordis.patch.yml' } });

    const patch = fs.readFileSync(path.join(dir, 'cordis.patch.yml'), 'utf8');
    expect(patch).toContain('- insert:');
    expect(patch).toContain('id: subagent-claude-demo');
    expect(patch).toContain("name: '@deepseek-ai/dsh-subagent-claude-code'");
    expect(patch).toContain('providerName: claude-demo');
    expect(patch).toContain('CLAUDE_CONFIG_DIR: "/tmp/demo"');
    expect(patch).toContain('permissionMode: auto');
    expect(patch).toContain('id: tool-subagent-claude-demo');
    expect(patch).toContain("name: '@deepseek-ai/dsh-tool-subagent'");
    expect(patch).toContain('provider: claude-demo');
    expect(patch).toContain('toolName: subagent_claude_demo');
    expect(patch).toContain('maxDepth: provider-managed');
  });

  test('passes a restart-required ChangeResult through unchanged', async () => {
    const restartResult = {
      changed: true,
      application: 'restart-required',
      restartReason: 'no-hmr',
      stage: 'install',
      target: '@agent-monitor-generated/claude-demo',
    };
    const pm = fakePluginManager({ installBundle: async () => restartResult });
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'addDefinition', {
      kind: 'provider-tool',
      slug: 'claude-demo',
      toolName: 'subagent_claude_demo',
    });
    expect(res).toEqual({ ok: true, result: restartResult });
  });

  test('rejects a duplicate generated slug before writing or installing', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const input = {
      kind: 'provider-tool',
      slug: 'claude-demo',
      toolName: 'subagent_claude_demo',
    };
    expect((await dispatchAction(ctx, 'addDefinition', input)).ok).toBe(true);
    pm.installBundle.mockClear();

    const second = await dispatchAction(ctx, 'addDefinition', input);
    expect(second).toEqual({
      ok: false,
      error: { code: 'DUPLICATE_SLUG', message: expect.any(String) },
    });
    expect(pm.installBundle).not.toHaveBeenCalled();
  });

  test('generates a codex provider-tool bundle using the codex provider row', async () => {
    const { ctx } = createCtx();
    const res = await dispatchAction(ctx, 'addDefinition', {
      kind: 'provider-tool',
      slug: 'codex-demo',
      toolName: 'subagent_codex_demo',
      codex: true,
      permissionMode: 'never',
    });
    expect(res.ok).toBe(true);
    const patch = fs.readFileSync(
      path.join(generatedDir, 'codex-demo', 'cordis.patch.yml'),
      'utf8',
    );
    expect(patch).toContain("name: '@deepseek-ai/dsh-subagent-codex'");
    expect(patch).toContain('id: subagent-codex-demo');
    expect(patch).toContain('providerName: codex-demo');
    expect(patch).toContain('permissionMode: never');
    expect(patch).not.toContain('CLAUDE_CONFIG_DIR');
    expect(patch).toContain('provider: codex-demo');
    expect(patch).toContain('toolName: subagent_codex_demo');
  });

  test('generates a preset-tool bundle with one spawn tool row', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'addDefinition', {
      kind: 'preset-tool',
      slug: 'go-helper',
      agentPreset: 'go-engineer',
      toolName: 'subagent_go_helper',
      modelSelection: true,
      agentOptions: {
        provider: 'wellflow',
        model: 'deepseek-v4.1-flash-1214',
        reasoningEffort: 'high',
      },
    });
    expect(res.ok).toBe(true);
    expect(pm.installBundle).toHaveBeenCalledWith(
      expect.stringContaining(path.join('generated-bundles', 'go-helper')),
      { enabled: true },
    );
    const dir = path.join(generatedDir, 'go-helper');
    const patch = fs.readFileSync(path.join(dir, 'cordis.patch.yml'), 'utf8');
    expect(patch).toContain('id: tool-subagent-go-helper');
    expect(patch).toContain('provider: spawn');
    expect(patch).toContain('toolName: subagent_go_helper');
    expect(patch).toContain('agentPreset: go-engineer');
    expect(patch).toContain('modelSelection: true');
    expect(patch).toContain('agentOptions:');
    expect(patch).toContain('provider: wellflow');
    expect(patch).toContain('model: deepseek-v4.1-flash-1214');
    expect(patch).toContain('reasoningEffort: high');
    expect(patch).not.toContain('dsh-subagent-claude-code');
    expect(patch.match(/- id: /g) ?? []).toHaveLength(1);
  });

  test('rejects an unknown kind without touching disk or pluginManager', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'addDefinition', {
      kind: 'nonsense',
      slug: 'claude-demo',
      toolName: 'subagent_claude_demo',
    });
    expect(res).toEqual({
      ok: false,
      error: { code: 'INVALID_KIND', message: expect.any(String) },
    });
    expect(fs.existsSync(generatedDir)).toBe(false);
    expect(pm.installBundle).not.toHaveBeenCalled();
  });

  test('rejects a slug that collides with an existing foreign bundle package name', async () => {
    const pm = fakePluginManager({
      listBundles: async () => [
        { name: '@local/claude-demo', enabled: true, removable: true, rows: [] },
      ],
    });
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'addDefinition', {
      kind: 'provider-tool',
      slug: 'claude-demo',
      toolName: 'subagent_claude_demo',
    });
    expect(res).toEqual({
      ok: false,
      error: { code: 'DUPLICATE_SLUG', message: expect.any(String) },
    });
    expect(fs.existsSync(generatedDir)).toBe(false);
    expect(pm.installBundle).not.toHaveBeenCalled();
  });

  test('listDefinitions reads the ownership marker from package.json in the bundle directory', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const add = await dispatchAction(ctx, 'addDefinition', {
      kind: 'provider-tool',
      slug: 'claude-demo',
      toolName: 'subagent_claude_demo',
    });
    expect(add.ok).toBe(true);
    const dir = path.join(generatedDir, 'claude-demo');

    const { ctx: ctx2 } = createCtx({
      tools: [{ name: 'subagent_claude_demo' }],
      pluginManager: fakePluginManager({
        listPlugins: async () => [
          {
            entryId: 'tool-subagent-claude-demo',
            moduleName: '@deepseek-ai/dsh-tool-subagent',
            enabled: true,
          },
        ],
        listBundles: async () => [
          {
            name: '@agent-monitor-generated/claude-demo',
            enabled: true,
            removable: true,
            source: dir,
            rows: [
              { rowId: 'tool-subagent-claude-demo', entryId: 'tool-subagent-claude-demo' },
            ],
          },
        ],
      }),
    });
    const res = await dispatchAction(ctx2, 'listDefinitions', {});
    expect(res.ok).toBe(true);
    expect(res.result[0]).toMatchObject({
      bundleName: '@agent-monitor-generated/claude-demo',
      owned: 'app-generated',
      removable: true,
    });
  });
});

describe('removeDefinition', () => {
  test('refuses a bundle without the app-generated marker', async () => {
    const pm = fakePluginManager({
      listPlugins: async () => [{ id: 'some-foreign', packageName: 'foo' }],
    });
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'removeDefinition', { bundleName: 'foo' });
    expect(res).toEqual({
      ok: false,
      error: { code: 'NOT_REMOVABLE', message: expect.any(String) },
    });
    expect(pm.removeBundle).not.toHaveBeenCalled();
  });

  test('refuses a foreign bundle even when listed in listBundles', async () => {
    const pm = fakePluginManager({
      listPlugins: async () => [
        { entryId: 'tool-subagent-claude-cma', bundleName: 'claude-subagent-profiles' },
      ],
      listBundles: async () => [
        {
          name: 'claude-subagent-profiles',
          enabled: true,
          removable: true,
          rows: [{ rowId: 'tool-subagent-claude-cma', entryId: 'tool-subagent-claude-cma' }],
        },
      ],
    });
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'removeDefinition', {
      bundleName: 'claude-subagent-profiles',
    });
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('NOT_REMOVABLE');
    expect(pm.removeBundle).not.toHaveBeenCalled();
  });

  test('removes an app-generated bundle identified by its marker and returns the ChangeResult', async () => {
    const removeResult = {
      changed: true,
      application: 'applied',
      stage: 'remove',
      target: '@agent-monitor-generated/claude-demo',
    };
    const pm = fakePluginManager({
      listPlugins: async () => [
        {
          id: 'tool-subagent-claude-demo',
          bundleName: '@agent-monitor-generated/claude-demo',
          agentMonitor: { ownedKind: 'definition', targetId: 'claude-demo' },
        },
      ],
      removeBundle: async () => removeResult,
    });
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'removeDefinition', {
      bundleName: '@agent-monitor-generated/claude-demo',
    });
    expect(res).toEqual({ ok: true, result: removeResult });
  });

  test('reads the ownership marker from package.json in the resolved bundle directory', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const add = await dispatchAction(ctx, 'addDefinition', {
      kind: 'provider-tool',
      slug: 'claude-demo',
      toolName: 'subagent_claude_demo',
    });
    expect(add.ok).toBe(true);
    const dir = path.join(generatedDir, 'claude-demo');

    const pm2 = fakePluginManager({
      listPlugins: async () => [],
      listBundles: async () => [
        {
          name: '@agent-monitor-generated/claude-demo',
          enabled: true,
          removable: true,
          source: dir,
          rows: [],
        },
      ],
    });
    const { ctx: ctx2 } = createCtx({ pluginManager: pm2 });
    const res = await dispatchAction(ctx2, 'removeDefinition', {
      bundleName: '@agent-monitor-generated/claude-demo',
    });
    expect(res.ok).toBe(true);
    expect(pm2.removeBundle).toHaveBeenCalledWith('@agent-monitor-generated/claude-demo');
  });

  test('refuses an unknown bundle name without calling removeBundle', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'removeDefinition', { bundleName: 'nope' });
    expect(res).toEqual({
      ok: false,
      error: { code: 'NOT_REMOVABLE', message: expect.any(String) },
    });
    expect(pm.removeBundle).not.toHaveBeenCalled();
  });
});

describe('setDefinitionEnabled', () => {
  test('enables a plugin entry directly by entryId, even for foreign bundles', async () => {
    const changeResult = {
      changed: true,
      application: 'applied',
      stage: 'enable',
      target: 'tool-subagent-claude-cma',
      enabled: false,
    };
    const pm = fakePluginManager({
      setPluginEnabled: mock(async () => changeResult),
    });
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'setDefinitionEnabled', {
      entryId: 'tool-subagent-claude-cma',
      enabled: false,
    });
    expect(res).toEqual({ ok: true, result: changeResult });
    expect(pm.setPluginEnabled).toHaveBeenCalledWith('tool-subagent-claude-cma', false);
    expect(pm.setBundleEnabled).not.toHaveBeenCalled();
  });

  test('toggles a bundle directly by bundleName', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'setDefinitionEnabled', {
      bundleName: 'claude-subagent-profiles',
      enabled: true,
    });
    expect(res.ok).toBe(true);
    expect(pm.setBundleEnabled).toHaveBeenCalledWith('claude-subagent-profiles', true);
    expect(pm.setPluginEnabled).not.toHaveBeenCalled();
  });

  test('surfaces a failed pluginManager ChangeResult as an error with its code', async () => {
    const pm = fakePluginManager({
      setPluginEnabled: mock(async () => ({
        changed: false,
        application: 'failed',
        stage: 'enable',
        target: 'include:tool-subagent-go-engineer',
        error: { code: 'unknown-plugin' },
      })),
    });
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'setDefinitionEnabled', {
      entryId: 'include:tool-subagent-go-engineer',
      enabled: false,
    });
    expect(res).toEqual({
      ok: false,
      error: { code: 'unknown-plugin', message: expect.any(String) },
    });
  });

  test('rejects a request with neither entryId nor bundleName', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'setDefinitionEnabled', { enabled: true });
    expect(res).toEqual({
      ok: false,
      error: { code: 'INVALID_INPUT', message: expect.any(String) },
    });
    expect(pm.setPluginEnabled).not.toHaveBeenCalled();
    expect(pm.setBundleEnabled).not.toHaveBeenCalled();
  });
});
