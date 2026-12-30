import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';
import { createFakeCtx, flushDebounce, makeTempStateDir } from './helpers.js';

let stateDir;
let fake;
let previousEnv;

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

describe('lane error lifecycle', () => {
  test('a refusal outcome sets lane.lastError (truncated), then a later completed run clears it', async () => {
    fake.ctx.emit('subagent/start', {
      runId: 'run_1',
      provider: 'claude-alpha',
      parentSessionId: 'parent-1',
      id: 'child-1',
      local: false,
    });
    await flushDebounce();

    const longMessage = 'y'.repeat(400);
    fake.ctx.emit('subagent/end', {
      runId: 'run_1',
      provider: 'claude-alpha',
      parentSessionId: 'parent-1',
      id: 'child-1',
      local: false,
      stopReason: 'refusal',
      lastAssistantMessage: { content: [{ type: 'text', text: longMessage }] },
    });
    await flushDebounce();

    let state = readState();
    let lane = state.lanes.find((l) => l.id === 'claude-alpha');
    expect(lane.lastOutcome).toBe('refusal');
    expect(lane.lastError).not.toBeNull();
    expect(lane.lastError.message).toHaveLength(300);
    expect(lane.recentRuns[0].outcome).toBe('refusal');
    expect(lane.recentRuns[0].error).toHaveLength(300);

    fake.ctx.emit('subagent/start', {
      runId: 'run_2',
      provider: 'claude-alpha',
      parentSessionId: 'parent-1',
      id: 'child-2',
      local: false,
    });
    fake.ctx.emit('subagent/end', {
      runId: 'run_2',
      provider: 'claude-alpha',
      parentSessionId: 'parent-1',
      id: 'child-2',
      local: false,
      stopReason: 'completed',
    });
    await flushDebounce();

    state = readState();
    lane = state.lanes.find((l) => l.id === 'claude-alpha');
    expect(lane.lastOutcome).toBe('completed');
    expect(lane.lastError).toBeNull();
    expect(lane.recentRuns).toHaveLength(2);
    expect(lane.recentRuns[0].runId).toBe('run_2');
    expect(lane.recentRuns[1].runId).toBe('run_1');
  });

  test('agent/error for a subagent child updates that lane lastError directly', async () => {
    fake.ctx.emit('subagent/start', {
      runId: 'run_3',
      provider: 'claude-alpha',
      parentSessionId: 'parent-1',
      id: 'child-3',
      local: false,
    });
    await flushDebounce();

    const childAgent = {
      id: 'child-3',
      status: 'running',
      model: { current: () => null },
      session: { header: { id: 'session-child-3', origin: 'subagent' } },
    };
    fake.ctx.emit('agent/error', { agent: childAgent, turn: 1, step: 1, error: new Error('tool crashed') });
    await flushDebounce();

    const state = readState();
    const lane = state.lanes.find((l) => l.id === 'claude-alpha');
    expect(lane.lastError.message).toBe('tool crashed');
  });
});
