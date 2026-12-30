import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';
import { createFakeCtx, flushDebounce, makeTempStateDir } from './helpers.js';

const FIXTURE_TOOLS = [
  { name: 'subagent' },
  { name: 'subagent_fork' },
  { name: 'subagent_claude_alpha' },
  { name: 'subagent_claude_beta' },
  { name: 'subagent_claude_gamma' },
  { name: 'subagent_codex' },
  { name: 'subagent_go_engineer' },
  { name: 'subagent_go_engineer_2' },
  { name: 'subagent_laravel_agent' },
  { name: 'subagent_laravel_agent_2' },
  { name: 'subagent_vue_engineer' },
  { name: 'subagent_yii2_agent' },
  // a non-subagent tool must be ignored by the catalog builder
  { name: 'read_file' },
];

let stateDir;
let fake;
let previousEnv;

beforeEach(() => {
  stateDir = makeTempStateDir();
  previousEnv = process.env.DSH_AGENT_MONITOR_STATE_DIR;
  process.env.DSH_AGENT_MONITOR_STATE_DIR = stateDir;
  fake = createFakeCtx({ tools: FIXTURE_TOOLS });
  apply(fake.ctx);
});

afterEach(() => {
  fake.dispose();
  process.env.DSH_AGENT_MONITOR_STATE_DIR = previousEnv;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('lane catalog', () => {
  test('derives all lanes from the tool catalog with id/name/kind/tool/provider, sorted alphabetically before the built-ins', async () => {
    await flushDebounce();
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'bridge-state.json'), 'utf8'));

    const expectedOrder = [
      ['claude-alpha', 'Claude Alpha', 'claude', 'subagent_claude_alpha', 'claude-alpha'],
      ['claude-beta', 'Claude Beta', 'claude', 'subagent_claude_beta', 'claude-beta'],
      ['claude-gamma', 'Claude Gamma', 'claude', 'subagent_claude_gamma', 'claude-gamma'],
      ['codex', 'Codex', 'codex', 'subagent_codex', 'codex'],
      ['go-engineer', 'Go Engineer', 'specialist', 'subagent_go_engineer', null],
      ['go-engineer-2', 'Go Engineer 2', 'specialist', 'subagent_go_engineer_2', null],
      ['laravel-agent', 'Laravel Agent', 'specialist', 'subagent_laravel_agent', null],
      ['laravel-agent-2', 'Laravel Agent 2', 'specialist', 'subagent_laravel_agent_2', null],
      ['vue-engineer', 'Vue Engineer', 'specialist', 'subagent_vue_engineer', null],
      ['yii2-agent', 'Yii2 Agent', 'specialist', 'subagent_yii2_agent', null],
      ['fork', 'Fork', 'fork', 'subagent_fork', null],
      ['subagent', 'Subagent', 'generic', 'subagent', null],
    ];

    expect(state.lanes).toHaveLength(12);
    state.lanes.forEach((lane, i) => {
      const [id, name, kind, tool, provider] = expectedOrder[i];
      expect(lane.id).toBe(id);
      expect(lane.name).toBe(name);
      expect(lane.kind).toBe(kind);
      expect(lane.tool).toBe(tool);
      expect(lane.provider).toBe(provider);
      expect(lane.running).toBe(0);
      expect(lane.activeRuns).toEqual([]);
      expect(lane.recentRuns).toEqual([]);
    });
  });

  test('sorts dynamically discovered lanes alphabetically before the built-in fork/subagent lanes', async () => {
    fake.dispose();
    const stateDir2 = makeTempStateDir();
    process.env.DSH_AGENT_MONITOR_STATE_DIR = stateDir2;
    const fake2 = createFakeCtx({
      tools: [...FIXTURE_TOOLS, { name: 'subagent_zeta_helper' }, { name: 'subagent_alpha_helper' }],
    });
    apply(fake2.ctx);
    await flushDebounce();
    const state = JSON.parse(fs.readFileSync(path.join(stateDir2, 'bridge-state.json'), 'utf8'));
    const ids = state.lanes.map((l) => l.id);
    expect(ids).toEqual([
      'alpha-helper',
      'claude-alpha',
      'claude-beta',
      'claude-gamma',
      'codex',
      'go-engineer',
      'go-engineer-2',
      'laravel-agent',
      'laravel-agent-2',
      'vue-engineer',
      'yii2-agent',
      'zeta-helper',
      'fork',
      'subagent',
    ]);
    const alpha = state.lanes.find((l) => l.id === 'alpha-helper');
    expect(alpha.name).toBe('Alpha Helper');
    expect(alpha.kind).toBe('specialist');
    expect(alpha.provider).toBeNull();
    const zeta = state.lanes.find((l) => l.id === 'zeta-helper');
    expect(zeta.name).toBe('Zeta Helper');
    fake2.dispose();
    fs.rmSync(stateDir2, { recursive: true, force: true });
  });

  test('exposes only the generic built-in lanes when there are no subagent tools', async () => {
    fake.dispose();
    const stateDir2 = makeTempStateDir();
    process.env.DSH_AGENT_MONITOR_STATE_DIR = stateDir2;
    const fake2 = createFakeCtx({ tools: [] });
    apply(fake2.ctx);
    await flushDebounce();
    const state = JSON.parse(fs.readFileSync(path.join(stateDir2, 'bridge-state.json'), 'utf8'));
    expect(state.lanes.map((l) => l.id)).toEqual(['fork', 'subagent']);
    expect(state.lanes.map((l) => l.name)).toEqual(['Fork', 'Subagent']);
    fake2.dispose();
    fs.rmSync(stateDir2, { recursive: true, force: true });
  });

  test('humanizes short all-letter segments as acronyms while keeping common words title-case', async () => {
    fake.dispose();
    const stateDir2 = makeTempStateDir();
    process.env.DSH_AGENT_MONITOR_STATE_DIR = stateDir2;
    const fake2 = createFakeCtx({
      tools: [
        { name: 'subagent_claude_abc' },
        { name: 'subagent_claude_qa' },
        { name: 'subagent_api_client' },
        { name: 'subagent_ui_web' },
        { name: 'subagent_go_engineer' },
        { name: 'subagent_vue_engineer' },
      ],
    });
    apply(fake2.ctx);
    await flushDebounce();
    const state = JSON.parse(fs.readFileSync(path.join(stateDir2, 'bridge-state.json'), 'utf8'));
    const names = Object.fromEntries(state.lanes.map((l) => [l.id, l.name]));
    expect(names['claude-abc']).toBe('Claude ABC');
    expect(names['claude-qa']).toBe('Claude QA');
    expect(names['api-client']).toBe('API Client');
    expect(names['ui-web']).toBe('UI Web');
    expect(names['go-engineer']).toBe('Go Engineer');
    expect(names['vue-engineer']).toBe('Vue Engineer');
    fake2.dispose();
    fs.rmSync(stateDir2, { recursive: true, force: true });
  });

  test('provider-added event adds a dynamic lane for a direct provider, but not for the spawn routing provider', async () => {
    fake.ctx.emit('subagent/provider-added', { name: 'claude-delta' });
    fake.ctx.emit('subagent/provider-added', { name: 'spawn' });
    fake.ctx.emit('subagent/provider-added', 'codex');
    await flushDebounce();
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'bridge-state.json'), 'utf8'));
    const delta = state.lanes.find((l) => l.id === 'claude-delta');
    expect(delta).toBeDefined();
    expect(delta.name).toBe('Claude Delta');
    expect(delta.kind).toBe('claude');
    expect(delta.provider).toBe('claude-delta');
    expect(delta.tool).toBeNull();
    expect(state.lanes.find((l) => l.id === 'spawn')).toBeUndefined();
    // codex is discovered from tools already; the event keeps a single lane.
    expect(state.lanes.filter((l) => l.id === 'codex')).toHaveLength(1);
  });

  test('provider-removed removes a dynamic lane with no active runs', async () => {
    fake.ctx.emit('subagent/provider-added', { name: 'claude-delta' });
    await flushDebounce();
    let state = JSON.parse(fs.readFileSync(path.join(stateDir, 'bridge-state.json'), 'utf8'));
    expect(state.lanes.find((l) => l.id === 'claude-delta')).toBeDefined();
    fake.ctx.emit('subagent/provider-removed', { name: 'claude-delta' });
    await flushDebounce();
    state = JSON.parse(fs.readFileSync(path.join(stateDir, 'bridge-state.json'), 'utf8'));
    expect(state.lanes.find((l) => l.id === 'claude-delta')).toBeUndefined();
  });
});
