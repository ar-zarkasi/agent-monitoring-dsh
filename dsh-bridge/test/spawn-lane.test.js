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
  fake = createFakeCtx({ tools: [{ name: 'subagent_go_engineer' }, { name: 'subagent_fork' }] });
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

describe('spawn / fork provider lane attribution', () => {
  test('provider "spawn" resolves to the child session agentPreset lane', async () => {
    fake.sessionsById.set('child-spawn-1', {
      header: { id: 'session-child-spawn-1', origin: 'subagent', agentPreset: 'go-engineer' },
    });

    fake.ctx.emit('subagent/start', {
      runId: 'run_spawn_1',
      provider: 'spawn',
      parentSessionId: 'parent-session-1',
      id: 'child-spawn-1',
      local: true,
    });
    await flushDebounce();

    const state = readState();
    const goEngineer = state.lanes.find((l) => l.id === 'go-engineer');
    expect(goEngineer.running).toBe(1);
    expect(goEngineer.activeRuns[0].runId).toBe('run_spawn_1');
    expect(goEngineer.activeRuns[0].provider).toBe('spawn');
    expect(goEngineer.provider).toBe('spawn');

    // Other lanes remain idle and receive no run from this event.
    const subagent = state.lanes.find((l) => l.id === 'subagent');
    expect(subagent).toBeDefined();
    expect(subagent.activeRuns).toEqual([]);
    expect(subagent.running).toBe(0);
  });

  test('provider "spawn" with no resolvable preset falls back to the generic "subagent" lane', async () => {
    fake.sessionsById.set('child-spawn-2', {
      header: { id: 'session-child-spawn-2', origin: 'subagent', agentPreset: null },
    });

    fake.ctx.emit('subagent/start', {
      runId: 'run_spawn_2',
      provider: 'spawn',
      parentSessionId: 'parent-session-1',
      id: 'child-spawn-2',
      local: true,
    });
    await flushDebounce();

    const state = readState();
    const subagentLane = state.lanes.find((l) => l.id === 'subagent');
    expect(subagentLane.running).toBe(1);
    expect(subagentLane.activeRuns[0].runId).toBe('run_spawn_2');
  });

  test('provider "fork" resolves to the "fork" lane', async () => {
    fake.ctx.emit('subagent/start', {
      runId: 'run_fork_1',
      provider: 'fork',
      parentSessionId: 'parent-session-1',
      id: 'child-fork-1',
      local: true,
    });
    await flushDebounce();

    const state = readState();
    const fork = state.lanes.find((l) => l.id === 'fork');
    expect(fork.running).toBe(1);
    expect(fork.activeRuns[0].runId).toBe('run_fork_1');
  });
});
