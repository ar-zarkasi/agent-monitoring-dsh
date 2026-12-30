import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';
import { createFakeCtx, makeTempStateDir } from './helpers.js';

let stateDir;
let fake;
let previousEnv;
let previousVersion;

beforeEach(() => {
  stateDir = makeTempStateDir();
  previousEnv = process.env.DSH_AGENT_MONITOR_STATE_DIR;
  previousVersion = process.env.DSH_CLIENT_VERSION;
  process.env.DSH_AGENT_MONITOR_STATE_DIR = stateDir;
  process.env.DSH_CLIENT_VERSION = '0.4.0-rc.2';
  fake = createFakeCtx({ tools: [{ name: 'subagent_claude_alpha' }] });
});

afterEach(() => {
  fake.dispose();
  process.env.DSH_AGENT_MONITOR_STATE_DIR = previousEnv;
  process.env.DSH_CLIENT_VERSION = previousVersion;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function statePath() {
  return path.join(stateDir, 'bridge-state.json');
}

describe('bridge-state.json file', () => {
  test('is created under DSH_AGENT_MONITOR_STATE_DIR, valid JSON, mode 0600, matching schema fields', async () => {
    apply(fake.ctx);

    expect(fs.existsSync(statePath())).toBe(true);
    const raw = fs.readFileSync(statePath(), 'utf8');
    const state = JSON.parse(raw);

    expect(state.schemaVersion).toBe(1);
    expect(state.source).toBe('dsh-bridge');
    expect(state.instanceId).toBe(`dsh-${process.pid}`);
    expect(state.dshVersion).toBe('0.4.0-rc.2');
    expect(state.pid).toBe(process.pid);
    expect(typeof state.startedAt).toBe('number');
    expect(typeof state.heartbeatAt).toBe('number');
    expect(state.lead).toMatchObject({ id: 'lead', name: 'DSH Lead', activeSessions: 0, sessions: [] });
    expect(Array.isArray(state.lanes)).toBe(true);
    // The state file is written synchronously at apply() with the discovered
    // lane plus the two generic built-in lanes.
    expect(state.lanes.map((l) => l.id)).toEqual(['claude-alpha', 'fork', 'subagent']);
    // lead (idle, no sessions yet) + 3 lanes.
    expect(state.summary).toEqual({ active: 0, idle: 4, error: 0 });

    const mode = fs.statSync(statePath()).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test('heartbeatAt advances on each ~1s tick without any events', async () => {
    apply(fake.ctx);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const first = JSON.parse(fs.readFileSync(statePath(), 'utf8')).heartbeatAt;

    await new Promise((resolve) => setTimeout(resolve, 1100));
    const second = JSON.parse(fs.readFileSync(statePath(), 'utf8')).heartbeatAt;

    expect(second).toBeGreaterThan(first);
    expect(second - first).toBeLessThan(2000);
  });

  test('dshVersion falls back to null when DSH_CLIENT_VERSION is unset', async () => {
    delete process.env.DSH_CLIENT_VERSION;
    apply(fake.ctx);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const state = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    expect(state.dshVersion).toBeNull();
  });
});
