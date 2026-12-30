import { describe, expect, mock, test } from 'bun:test';
import { dispatchAction } from '../../control/actions.js';
import { fakeCtx } from '../helpers.js';

function mockResolve(value) {
  return mock(async () => value);
}

function withServices(services) {
  const fake = fakeCtx();
  for (const [name, service] of Object.entries(services)) {
    if (service !== undefined) fake.servicesByName.set(name, service);
  }
  return fake.ctx;
}

describe('externalModelSwitch', () => {
  test('finds the owning provider control service and delegates', async () => {
    const claudeControl = {
      listRuns: () => ['run-a'],
      requestModelSwitch: mockResolve({ outcome: 'switched' }),
    };
    const codexControl = {
      listRuns: () => ['run-b'],
      requestModelSwitch: mock(async () => ({ outcome: 'switched' })),
    };
    const ctx = withServices({
      agentMonitorClaudeControl: claudeControl,
      agentMonitorCodexControl: codexControl,
    });

    const res = await dispatchAction(ctx, 'externalModelSwitch', {
      runId: 'run-a',
      provider: 'anthropic',
      model: 'x',
    });

    expect(res).toEqual({ ok: true, result: { outcome: 'switched' } });
    expect(claudeControl.requestModelSwitch).toHaveBeenCalledWith(
      'run-a',
      { provider: 'anthropic', model: 'x' },
      undefined,
    );
    expect(codexControl.requestModelSwitch).not.toHaveBeenCalled();
  });

  test('routes a codex run to the codex control service and forwards graceMs', async () => {
    const claudeControl = {
      listRuns: () => ['run-a'],
      requestModelSwitch: mock(async () => ({ outcome: 'switched' })),
    };
    const codexControl = {
      listRuns: () => ['run-b'],
      requestModelSwitch: mockResolve({ outcome: 'hard-stopped', detail: 'turn aborted' }),
    };
    const ctx = withServices({
      agentMonitorClaudeControl: claudeControl,
      agentMonitorCodexControl: codexControl,
    });

    const res = await dispatchAction(ctx, 'externalModelSwitch', {
      runId: 'run-b',
      provider: 'openai',
      model: 'gpt-5',
      graceMs: 2500,
    });

    expect(res).toEqual({
      ok: true,
      result: { outcome: 'hard-stopped', detail: 'turn aborted' },
    });
    expect(codexControl.requestModelSwitch).toHaveBeenCalledWith(
      'run-b',
      { provider: 'openai', model: 'gpt-5' },
      2500,
    );
    expect(claudeControl.requestModelSwitch).not.toHaveBeenCalled();
  });

  test('works when only one of the two control services is registered', async () => {
    const codexControl = {
      listRuns: () => ['run-b'],
      requestModelSwitch: mockResolve({ outcome: 'switched' }),
    };
    const ctx = withServices({ agentMonitorCodexControl: codexControl });

    const res = await dispatchAction(ctx, 'externalModelSwitch', {
      runId: 'run-b',
      provider: 'openai',
      model: 'gpt-5',
    });

    expect(res).toEqual({ ok: true, result: { outcome: 'switched' } });
    expect(codexControl.requestModelSwitch).toHaveBeenCalledWith(
      'run-b',
      { provider: 'openai', model: 'gpt-5' },
      undefined,
    );
  });

  test('unknown runId returns RUN_NOT_FOUND without touching either service', async () => {
    const claudeControl = {
      listRuns: () => ['run-a'],
      requestModelSwitch: mock(async () => ({ outcome: 'switched' })),
    };
    const codexControl = {
      listRuns: () => ['run-b'],
      requestModelSwitch: mock(async () => ({ outcome: 'switched' })),
    };
    const ctx = withServices({
      agentMonitorClaudeControl: claudeControl,
      agentMonitorCodexControl: codexControl,
    });

    const res = await dispatchAction(ctx, 'externalModelSwitch', {
      runId: 'run-unknown',
      provider: 'anthropic',
      model: 'x',
    });

    expect(res).toEqual({
      ok: false,
      error: { code: 'RUN_NOT_FOUND', message: expect.any(String) },
    });
    expect(claudeControl.requestModelSwitch).not.toHaveBeenCalled();
    expect(codexControl.requestModelSwitch).not.toHaveBeenCalled();
  });

  test('no registered control services returns RUN_NOT_FOUND', async () => {
    const ctx = withServices({});

    const res = await dispatchAction(ctx, 'externalModelSwitch', {
      runId: 'run-a',
      provider: 'anthropic',
      model: 'x',
    });

    expect(res).toEqual({
      ok: false,
      error: { code: 'RUN_NOT_FOUND', message: expect.any(String) },
    });
  });

  test('skips a control service whose listRuns is not a function', async () => {
    const broken = { requestModelSwitch: mock(async () => ({ outcome: 'switched' })) };
    const claudeControl = {
      listRuns: () => ['run-a'],
      requestModelSwitch: mockResolve({ outcome: 'switched' }),
    };
    const ctx = withServices({
      agentMonitorClaudeControl: broken,
      agentMonitorCodexControl: claudeControl,
    });

    const res = await dispatchAction(ctx, 'externalModelSwitch', {
      runId: 'run-a',
      provider: 'anthropic',
      model: 'x',
    });

    expect(res).toEqual({ ok: true, result: { outcome: 'switched' } });
    expect(broken.requestModelSwitch).not.toHaveBeenCalled();
  });
});

describe('listExternalContinuable', () => {
  test('concatenates runs from both control services', async () => {
    const ctx = withServices({
      agentMonitorClaudeControl: { listRuns: () => ['run-a', 'run-c'] },
      agentMonitorCodexControl: { listRuns: () => ['run-b'] },
    });

    const res = await dispatchAction(ctx, 'listExternalContinuable');

    expect(res).toEqual({ ok: true, result: ['run-a', 'run-c', 'run-b'] });
  });

  test('returns only the registered service runs', async () => {
    const ctx = withServices({
      agentMonitorCodexControl: { listRuns: () => ['run-b'] },
    });

    const res = await dispatchAction(ctx, 'listExternalContinuable');

    expect(res).toEqual({ ok: true, result: ['run-b'] });
  });

  test('returns an empty list when neither control service is registered', async () => {
    const ctx = withServices({});

    const res = await dispatchAction(ctx, 'listExternalContinuable');

    expect(res).toEqual({ ok: true, result: [] });
  });
});
