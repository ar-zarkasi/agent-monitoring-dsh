import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';
import { createFakeCtx, flushDebounce, makeChildAgent, makeTempStateDir, toolCallEvent } from './helpers.js';

let stateDir;
let fake;
let previousEnv;
const model = { provider: 'wellflow', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'high' };
const info = {
  runId: 'run-go', id: 'child-go', parentSessionId: 'parent', provider: 'spawn', local: true,
};

beforeEach(() => {
  stateDir = makeTempStateDir();
  previousEnv = process.env.DSH_AGENT_MONITOR_STATE_DIR;
  process.env.DSH_AGENT_MONITOR_STATE_DIR = stateDir;
  fake = createFakeCtx({ tools: [{ name: 'subagent_go_engineer' }] });
  fake.sessionsById.set(info.id, { header: { origin: 'subagent', agentPreset: 'go-engineer' } });
  apply(fake.ctx);
});

afterEach(() => {
  fake.dispose();
  if (previousEnv === undefined) delete process.env.DSH_AGENT_MONITOR_STATE_DIR;
  else process.env.DSH_AGENT_MONITOR_STATE_DIR = previousEnv;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function lane(id = 'go-engineer') {
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'bridge-state.json'), 'utf8'));
  return state.lanes.find((entry) => entry.id === id);
}

function setChild(currentModel) {
  const child = makeChildAgent(info.id, { model: currentModel });
  fake.agentsById.set(info.id, child);
  return child;
}

async function endRun() {
  fake.ctx.emit('subagent/end', { ...info, stopReason: 'completed' });
  fake.agentsById.delete(info.id);
  await flushDebounce();
}

describe('native child model capture', () => {
  test('captures a normalized model at start and retains it after the child disappears', async () => {
    const current = { ...model, extra: 'not part of the snapshot' };
    setChild(current);
    fake.ctx.emit('subagent/start', info);
    // No child remains for either the debounced write or the end fallback.
    fake.agentsById.delete(info.id);
    current.model = 'changed-after-start';
    await flushDebounce();
    expect(lane().activeRuns[0].model).toEqual(model);
    await endRun();
    expect(lane().recentRuns[0].model).toEqual(model);
  });

  test('heartbeat captures models that become available later across active lanes', async () => {
    const child = setChild(null);
    const secondInfo = { ...info, runId: 'run-vue', id: 'child-vue' };
    const second = makeChildAgent(secondInfo.id);
    fake.agentsById.set(secondInfo.id, second);
    fake.sessionsById.set(secondInfo.id, { header: { origin: 'subagent', agentPreset: 'vue-engineer' } });
    fake.ctx.emit('subagent/start', info);
    fake.ctx.emit('subagent/start', secondInfo);
    await flushDebounce();
    expect(lane().activeRuns[0].model).toBeNull();
    expect(lane('vue-engineer').activeRuns[0].model).toBeNull();

    child.model.current = () => model;
    second.model.current = () => ({ provider: 'other', model: 'other-model' });
    // No new event schedules a write: only the heartbeat can publish this.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(lane().activeRuns[0].model).toEqual(model);
    expect(lane('vue-engineer').activeRuns[0].model).toEqual({ provider: 'other', model: 'other-model' });
    fake.agentsById.delete(info.id);
    await endRun();
    expect(lane().recentRuns[0].model).toEqual(model);
  });

  test('captures a model available only at end before the child is disposed', async () => {
    const child = setChild(null);
    fake.ctx.emit('subagent/start', info);
    await flushDebounce();
    expect(lane().activeRuns[0].model).toBeNull();
    child.model.current = () => model;
    await endRun();
    expect(lane().activeRuns).toEqual([]);
    expect(lane().recentRuns[0].model).toEqual(model);
  });

  test('preserves the tool-call model through start, heartbeat and end', async () => {
    const queued = { provider: 'queued-provider', model: 'queued-model', reasoningEffort: 'low' };
    fake.ctx.emit('session/event', { header: { id: info.parentSessionId } },
      toolCallEvent('subagent_go_engineer', { ...queued, reasoning_effort: queued.reasoningEffort }));
    setChild(model);
    fake.ctx.emit('subagent/start', info);
    await flushDebounce();
    expect(lane().activeRuns[0].model).toEqual(queued);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(lane().activeRuns[0].model).toEqual(queued);
    await endRun();
    expect(lane().recentRuns[0].model).toEqual(queued);
  });

  test.each([
    null, undefined, 'provider/model', [], {},
    { provider: '', model: 'model' },
    { provider: 'provider', model: '' },
    { provider: '   ', model: 'model' },
    { provider: 'provider', model: '\t' },
    { provider: 42, model: 'model' },
    { provider: 'provider', model: {} },
  ].map((value) => [value]))('ignores invalid child model %j at start, write and end', async (invalid) => {
    setChild(invalid);
    fake.ctx.emit('subagent/start', info);
    await flushDebounce();
    expect(lane().activeRuns[0].model).toBeNull();
    await endRun();
    expect(lane().recentRuns[0].model).toBeNull();
  });

  test.each(['lookup', 'current'])('tolerates a throwing child %s and retries later', async (source) => {
    const child = setChild(null);
    const get = fake.ctx.agents.get;
    const fail = () => { throw new Error('child unavailable'); };
    if (source === 'lookup') fake.ctx.agents.get = fail;
    else child.model.current = fail;
    fake.ctx.emit('subagent/start', info);
    await flushDebounce();
    expect(lane().activeRuns[0].model).toBeNull();
    fake.ctx.agents.get = get;
    child.model.current = () => model;
    await endRun();
    expect(lane().recentRuns[0].model).toEqual(model);
  });

  test('omits invalid optional reasoning effort from a valid model', async () => {
    setChild({ ...model, reasoningEffort: {} });
    fake.ctx.emit('subagent/start', info);
    await endRun();
    expect(lane().recentRuns[0].model).toEqual({ provider: model.provider, model: model.model });
  });
});
