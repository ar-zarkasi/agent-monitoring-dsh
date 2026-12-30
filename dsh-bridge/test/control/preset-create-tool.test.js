import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dispatchAction } from '../../control/actions.js';
import { fakeCtx, fakePluginManager, makeTempStateDir } from '../helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const skillDir = path.resolve(here, '../fixtures/preset-skills');
const previousStateDir = process.env.DSH_AGENT_MONITOR_STATE_DIR;
let stateDir;
let generatedDir;
const cleanupPaths = [];

function createCtx(overrides = {}) {
  return fakeCtx({ pluginManager: fakePluginManager(), ...overrides });
}

function baseInput(overrides = {}) {
  return {
    kind: 'preset-create-tool',
    slug: 'go-reviewer',
    displayName: 'Go Reviewer',
    description: 'Reviews Go PRs for style and correctness.',
    persona: { text: '# Go Reviewer\nYou review Go code.' },
    ...overrides,
  };
}

function outsideHomeFile(name, bytes = 'outside') {
  const file = path.join(os.tmpdir(), `preset-create-tool-${process.pid}-${name}`);
  fs.writeFileSync(file, bytes);
  cleanupPaths.push(file);
  return file;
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
  for (const p of cleanupPaths.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

describe('preset-create-tool validation', () => {
  test('rejects when persona has both text and soulPath', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(
      ctx,
      'addDefinition',
      baseInput({ persona: { text: 'a', soulPath: '/tmp/x' } }),
    );
    expect(res).toEqual({
      ok: false,
      error: { code: 'INVALID_PERSONA', message: expect.any(String) },
    });
    expect(fs.existsSync(generatedDir)).toBe(false);
    expect(pm.installBundle).not.toHaveBeenCalled();
  });

  test('rejects when persona has neither text nor soulPath', async () => {
    const { ctx } = createCtx();
    const res = await dispatchAction(ctx, 'addDefinition', baseInput({ persona: {} }));
    expect(res).toEqual({
      ok: false,
      error: { code: 'INVALID_PERSONA', message: expect.any(String) },
    });
  });

  test('rejects a soulPath whose realpath resolves outside $HOME, even via a symlink', async () => {
    const outside = outsideHomeFile('soul.md');
    if (fs.realpathSync(outside).startsWith(os.homedir() + path.sep)) return;
    const link = path.join(stateDir, 'sneaky-link.md');
    fs.symlinkSync(outside, link);
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(
      ctx,
      'addDefinition',
      baseInput({ persona: { soulPath: link } }),
    );
    expect(res).toEqual({
      ok: false,
      error: { code: 'INVALID_PATH', message: expect.any(String) },
    });
    expect(fs.existsSync(generatedDir)).toBe(false);
    expect(pm.installBundle).not.toHaveBeenCalled();
  });

  test('rejects a soulPath larger than 262144 bytes', async () => {
    const big = path.join(skillDir, `..`, `oversized-soul-${process.pid}.md`);
    cleanupPaths.push(big);
    fs.writeFileSync(big, 'x'.repeat(262145));
    const { ctx } = createCtx();
    const res = await dispatchAction(
      ctx,
      'addDefinition',
      baseInput({ persona: { soulPath: big } }),
    );
    expect(res).toEqual({
      ok: false,
      error: { code: 'INVALID_PATH', message: expect.any(String) },
    });
  });

  test('rejects a skillDirs entry that is a file rather than a directory', async () => {
    const { ctx } = createCtx();
    const res = await dispatchAction(
      ctx,
      'addDefinition',
      baseInput({ skillDirs: [path.join(skillDir, 'README.md')] }),
    );
    expect(res).toEqual({
      ok: false,
      error: { code: 'INVALID_PATH', message: expect.any(String) },
    });
  });

  test('rejects a skillDirs entry outside $HOME', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preset-skill-outside-'));
    cleanupPaths.push(outsideDir);
    if (fs.realpathSync(outsideDir).startsWith(os.homedir() + path.sep)) return;
    const { ctx } = createCtx();
    const res = await dispatchAction(
      ctx,
      'addDefinition',
      baseInput({ skillDirs: [outsideDir] }),
    );
    expect(res).toEqual({
      ok: false,
      error: { code: 'INVALID_PATH', message: expect.any(String) },
    });
  });

  test('rejects a displayName or description that is empty or longer than 2000 code units', async () => {
    const { ctx } = createCtx();
    for (const overrides of [
      { displayName: '' },
      { description: '' },
      { description: 'x'.repeat(2001) },
    ]) {
      const res = await dispatchAction(ctx, 'addDefinition', baseInput(overrides));
      expect(res).toEqual({
        ok: false,
        error: { code: 'INVALID_INPUT', message: expect.any(String) },
      });
    }
    expect(fs.existsSync(generatedDir)).toBe(false);
  });

  test('rejects an explicit toolName that does not match the subagent pattern', async () => {
    const { ctx } = createCtx();
    const res = await dispatchAction(
      ctx,
      'addDefinition',
      baseInput({ toolName: 'Bad-Name' }),
    );
    expect(res).toEqual({
      ok: false,
      error: { code: 'INVALID_TOOL_NAME', message: expect.any(String) },
    });
  });

  test('rejects a toolName that collides with an existing tool before writing', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({
      pluginManager: pm,
      tools: [{ name: 'subagent_go_reviewer' }],
    });
    const res = await dispatchAction(ctx, 'addDefinition', baseInput());
    expect(res).toEqual({
      ok: false,
      error: { code: 'DUPLICATE_TOOL_NAME', message: expect.any(String) },
    });
    expect(fs.existsSync(generatedDir)).toBe(false);
    expect(pm.installBundle).not.toHaveBeenCalled();
  });

  test('rejects a slug that collides with an existing hand-authored preset id before any write', async () => {
    const pm = fakePluginManager({
      listPlugins: async () => [
        {
          entryId: 'preset-go-reviewer',
          moduleName: '@deepseek-ai/dsh-agent-preset',
          config: { id: 'go-reviewer' },
          enabled: true,
        },
      ],
    });
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'addDefinition', baseInput());
    expect(res).toEqual({
      ok: false,
      error: { code: 'DUPLICATE_SLUG', message: expect.any(String) },
    });
    expect(fs.existsSync(generatedDir)).toBe(false);
    expect(pm.installBundle).not.toHaveBeenCalled();
  });
});

describe('preset-create-tool generated bundle', () => {
  test('generates a two-row bundle with SOUL.md and the standard toolset and installs it', async () => {
    const pm = fakePluginManager();
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(
      ctx,
      'addDefinition',
      baseInput({
        skillDirs: [skillDir],
        agentOptions: { provider: 'wellflow', model: 'claude-haiku-5-5', reasoningEffort: 'medium' },
      }),
    );
    expect(res.ok).toBe(true);
    const dir = path.join(generatedDir, 'go-reviewer');
    expect(pm.installBundle).toHaveBeenCalledWith(dir, { enabled: true });
    expect(fs.readFileSync(path.join(dir, 'SOUL.md'), 'utf8')).toBe(
      '# Go Reviewer\nYou review Go code.',
    );

    const patch = Bun.YAML.parse(fs.readFileSync(path.join(dir, 'cordis.patch.yml'), 'utf8'));
    const rows = patch[0].insert;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: 'preset-go-reviewer', name: '@deepseek-ai/dsh-agent-preset' });
    expect(rows[0].config.id).toBe('go-reviewer');
    expect(rows[0].config.plugins.map((p) => p.id)).toEqual([
      'persona',
      'agent-instructions',
      'tool-bash',
      'tool-pwsh',
      'tool-fs',
      'tool-fs-search',
      'tool-jobs',
      'skill-filesystem',
      'tool-skill',
      'tool-todo',
      'tool-web',
      'compaction',
    ]);
    const plugin = (id) => rows[0].config.plugins.find((p) => p.id === id);
    expect(plugin('persona').config.prefix).toBe(
      `process.getBuiltinModule('node:fs').readFileSync(${JSON.stringify(path.join(dir, 'SOUL.md'))}, 'utf8')`,
    );
    expect(plugin('skill-filesystem').config).toEqual({
      includeDefaultRoots: false,
      customSkillDirs: [fs.realpathSync(skillDir)],
    });
    expect(rows[1]).toMatchObject({
      id: 'tool-subagent-go-reviewer',
      name: '@deepseek-ai/dsh-tool-subagent',
      config: {
        provider: 'spawn',
        agentPreset: 'go-reviewer',
        toolName: 'subagent_go_reviewer',
        agentOptions: { provider: 'wellflow', model: 'claude-haiku-5-5', reasoningEffort: 'medium' },
      },
    });

    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    expect(pkg.agentMonitor).toEqual({ ownedKind: 'definition', targetId: 'go-reviewer' });
  });

  test('a description and displayName containing quotes, colons and newlines round-trip exactly', async () => {
    const description = 'Handles "edge: cases"\nline two # not a comment';
    const displayName = 'Go: "Quoted" Reviewer';
    const { ctx } = createCtx();
    const res = await dispatchAction(ctx, 'addDefinition', baseInput({ description, displayName }));
    expect(res.ok).toBe(true);
    const patch = Bun.YAML.parse(
      fs.readFileSync(path.join(generatedDir, 'go-reviewer', 'cordis.patch.yml'), 'utf8'),
    );
    expect(patch[0].insert[0].config.description).toBe(description);
    expect(patch[0].insert[0].config.name).toBe(displayName);
  });

  test('defaults toolName to subagent_<slug with underscores> when omitted', async () => {
    const { ctx } = createCtx();
    const res = await dispatchAction(ctx, 'addDefinition', baseInput({ slug: 'go-review-2' }));
    expect(res.ok).toBe(true);
    const patch = Bun.YAML.parse(
      fs.readFileSync(path.join(generatedDir, 'go-review-2', 'cordis.patch.yml'), 'utf8'),
    );
    expect(patch[0].insert[1].config.toolName).toBe('subagent_go_review_2');
  });

  test('a persona-only preset with no skillDirs is valid and gets an empty custom skill list', async () => {
    const { ctx } = createCtx();
    const res = await dispatchAction(ctx, 'addDefinition', baseInput());
    expect(res.ok).toBe(true);
    const patch = Bun.YAML.parse(
      fs.readFileSync(path.join(generatedDir, 'go-reviewer', 'cordis.patch.yml'), 'utf8'),
    );
    const skills = patch[0].insert[0].config.plugins.find((p) => p.id === 'skill-filesystem');
    expect(skills.config).toEqual({ includeDefaultRoots: false, customSkillDirs: [] });
  });

  test('removeDefinition removes a generated preset bundle as one unit', async () => {
    const { ctx: addCtx } = createCtx();
    expect((await dispatchAction(addCtx, 'addDefinition', baseInput())).ok).toBe(true);

    const pm = fakePluginManager({
      listBundles: async () => [
        {
          name: '@agent-monitor-generated/go-reviewer',
          enabled: true,
          removable: true,
          dir: path.join(generatedDir, 'go-reviewer'),
          rows: [],
        },
      ],
    });
    const { ctx } = createCtx({ pluginManager: pm });
    const res = await dispatchAction(ctx, 'removeDefinition', {
      bundleName: '@agent-monitor-generated/go-reviewer',
    });
    expect(res.ok).toBe(true);
    expect(pm.removeBundle).toHaveBeenCalledWith('@agent-monitor-generated/go-reviewer');
  });
});
