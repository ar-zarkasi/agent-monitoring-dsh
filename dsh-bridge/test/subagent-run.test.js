import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';
import { createFakeCtx, flushDebounce, makeTempStateDir, toolCallEvent } from './helpers.js';

let stateDir;
let fake;
let previousEnv;
const parentSession = { header: { id: 'parent-session-1', origin: 'root' } };

beforeEach(() => {
  stateDir = makeTempStateDir();
  previousEnv = process.env.DSH_AGENT_MONITOR_STATE_DIR;
  process.env.DSH_AGENT_MONITOR_STATE_DIR = stateDir;
  fake = createFakeCtx({ tools: [{ name: 'subagent_claude_alpha' }] });
  apply(fake.ctx);
});

afterEach(() => {
  fake.dispose();
  process.env.DSH_AGENT_MONITOR_STATE_DIR = previousEnv;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function readState() {
  return JSON.parse(fs.readFileSync(path.join(stateDir, 'bridge-state.json'), 'utf8'));
}

describe('claude-alpha subagent run lifecycle', () => {
  test('tool/call description becomes taskTitle + model, carried through start and into recentRuns', async () => {
    fake.ctx.emit(
      'session/event',
      parentSession,
      toolCallEvent('subagent_claude_alpha', {
        description: 'Survey API endpoints',
        prompt: 'Look through the repo and list every REST endpoint in detail...',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
      }),
    );

    fake.ctx.emit('subagent/start', {
      runId: 'run_abc',
      provider: 'claude-alpha',
      parentSessionId: 'parent-session-1',
      id: 'child-session-1',
      local: false,
    });
    await flushDebounce();

    let state = readState();
    let lane = state.lanes.find((l) => l.id === 'claude-alpha');
    expect(lane.running).toBe(1);
    expect(lane.activeRuns).toHaveLength(1);
    const activeRun = lane.activeRuns[0];
    expect(activeRun.taskTitle).toBe('Survey API endpoints');
    expect(activeRun.model).toEqual({ provider: 'anthropic', model: 'claude-sonnet-4-5' });
    expect(activeRun.tool).toBe('subagent_claude_alpha');
    expect(lane.provider).toBe('claude-alpha');
    expect(activeRun.provider).toBe('claude-alpha');
    expect(typeof activeRun.elapsedMs).toBe('number');

    await new Promise((resolve) => setTimeout(resolve, 20));

    fake.ctx.emit('subagent/end', {
      runId: 'run_abc',
      provider: 'claude-alpha',
      parentSessionId: 'parent-session-1',
      id: 'child-session-1',
      local: false,
      stopReason: 'completed',
    });
    await flushDebounce();

    state = readState();
    lane = state.lanes.find((l) => l.id === 'claude-alpha');
    expect(lane.running).toBe(0);
    expect(lane.activeRuns).toEqual([]);
    expect(lane.lastOutcome).toBe('completed');
    expect(lane.lastError).toBeNull();
    expect(lane.recentRuns).toHaveLength(1);
    const recent = lane.recentRuns[0];
    expect(recent.runId).toBe('run_abc');
    expect(recent.taskTitle).toBe('Survey API endpoints');
    expect(recent.model).toEqual({ provider: 'anthropic', model: 'claude-sonnet-4-5' });
    expect(recent.outcome).toBe('completed');
    expect(recent.error).toBeNull();
    expect(recent.elapsedMs).toBeGreaterThanOrEqual(20);
  });

  test('falls back to prompt prefix when description/name are absent', async () => {
    fake.ctx.emit(
      'session/event',
      parentSession,
      toolCallEvent('subagent_claude_alpha', {
        prompt: 'x'.repeat(200),
      }),
    );
    fake.ctx.emit('subagent/start', {
      runId: 'run_xyz',
      provider: 'claude-alpha',
      parentSessionId: 'parent-session-1',
      id: 'child-session-2',
      local: false,
    });
    await flushDebounce();

    const state = readState();
    const lane = state.lanes.find((l) => l.id === 'claude-alpha');
    expect(lane.activeRuns[0].taskTitle).toBe('x'.repeat(80));
  });
});
