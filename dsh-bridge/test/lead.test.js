import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';
import { createFakeCtx, flushDebounce, makeRootAgent, makeTempStateDir } from './helpers.js';

let stateDir;
let fake;
let previousEnv;
let agent;

beforeEach(() => {
  stateDir = makeTempStateDir();
  previousEnv = process.env.DSH_AGENT_MONITOR_STATE_DIR;
  process.env.DSH_AGENT_MONITOR_STATE_DIR = stateDir;
  fake = createFakeCtx({ tools: [] });
  agent = makeRootAgent('lead-agent-1', {
    status: 'idle',
    cwd: '/Users/example/Workspaces/others/agent-monitoring',
    model: { provider: 'deepseek-official', model: 'deepseek-flash' },
  });
  fake.agentsById.set(agent.id, agent);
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

describe('lead session tracking', () => {
  test('agent/created registers a lead session as idle', async () => {
    fake.ctx.emit('agent/created', { agent, source: 'test' });
    await flushDebounce();
    const state = readState();
    expect(state.lead.activeSessions).toBe(0);
    expect(state.lead.sessions).toHaveLength(1);
    const session = state.lead.sessions[0];
    expect(session.status).toBe('idle');
    expect(session.startedAt).toBeNull();
    expect(session.cwd).toBe('/Users/example/Workspaces/others/agent-monitoring');
    expect(session.model).toEqual({ provider: 'deepseek-official', model: 'deepseek-flash' });
  });

  test('agent/status running -> idle tracks startedAt/elapsedMs transitions', async () => {
    fake.ctx.emit('agent/created', { agent, source: 'test' });

    agent.status = 'running';
    fake.ctx.emit('agent/status', { agent, status: 'running' });
    await flushDebounce();

    let state = readState();
    expect(state.lead.activeSessions).toBe(1);
    let session = state.lead.sessions[0];
    expect(session.status).toBe('running');
    expect(typeof session.startedAt).toBe('number');
    expect(session.elapsedMs).toBeGreaterThanOrEqual(0);

    await new Promise((resolve) => setTimeout(resolve, 30));

    agent.status = 'idle';
    fake.ctx.emit('agent/status', { agent, status: 'idle' });
    await flushDebounce();

    state = readState();
    expect(state.lead.activeSessions).toBe(0);
    session = state.lead.sessions[0];
    expect(session.status).toBe('idle');
    expect(session.startedAt).toBeNull();
    expect(session.elapsedMs).toBeGreaterThanOrEqual(30);
  });

  test('a root agent/error sets lastError, and running clears it again', async () => {
    fake.ctx.emit('agent/created', { agent, source: 'test' });
    fake.ctx.emit('agent/error', { agent, turn: 1, step: 1, error: new Error('boom') });
    await flushDebounce();

    let state = readState();
    expect(state.lead.sessions[0].lastError.message).toBe('boom');
    expect(state.lead.lastError.message).toBe('boom');

    agent.status = 'running';
    fake.ctx.emit('agent/status', { agent, status: 'running' });
    await flushDebounce();

    state = readState();
    expect(state.lead.sessions[0].lastError).toBeNull();
    expect(state.lead.lastError).toBeNull();
  });
});
