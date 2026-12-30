import { describe, expect, mock, test } from 'bun:test';
import { dispatchAction } from '../../control/actions.js';
import { fakeCtx } from '../helpers.js';

function mockFn(impl = () => {}) {
  return mock(impl);
}

function mockResolve(value) {
  return mock(async () => value);
}

function mockReject(error) {
  return mock(async () => {
    throw error;
  });
}

function subagentError(code) {
  return Object.assign(new Error('x'), { name: 'SubagentError', code });
}

describe('selectChildModel', () => {
  test('on a running child succeeds and does not throw even though it applies next step', async () => {
    const subagents = { selectModel: mockResolve({ provider: 'wellflow', model: 'claude-haiku-5-5' }) };
    const ctx = fakeCtx({ subagents }).ctx;
    const res = await dispatchAction(ctx, 'selectChildModel', {
      childSessionId: 'child-1',
      provider: 'wellflow',
      model: 'claude-haiku-5-5',
    });
    expect(res).toEqual({
      ok: true,
      result: { selected: { provider: 'wellflow', model: 'claude-haiku-5-5' } },
    });
    expect(subagents.selectModel).toHaveBeenCalledWith(
      'child-1',
      { provider: 'wellflow', model: 'claude-haiku-5-5' },
      { kind: 'user' },
      expect.anything(),
    );
  });

  test('on a cold child restores and records the choice without emitting start/end events', async () => {
    const subagents = {
      selectModel: mockResolve({ provider: 'wellflow', model: 'claude-haiku-5-5', reasoningEffort: 'low' }),
    };
    const fake = fakeCtx({ subagents });
    const emitted = [];
    const originalEmit = fake.ctx.emit;
    fake.ctx.emit = (event, ...args) => {
      emitted.push(event);
      return originalEmit.call(fake.ctx, event, ...args);
    };

    const res = await dispatchAction(fake.ctx, 'selectChildModel', {
      childSessionId: 'cold-child',
      provider: 'wellflow',
      model: 'claude-haiku-5-5',
      reasoningEffort: 'low',
    });

    expect(res).toEqual({
      ok: true,
      result: {
        selected: { provider: 'wellflow', model: 'claude-haiku-5-5', reasoningEffort: 'low' },
      },
    });
    expect(subagents.selectModel).toHaveBeenCalledWith(
      'cold-child',
      { provider: 'wellflow', model: 'claude-haiku-5-5', reasoningEffort: 'low' },
      { kind: 'user' },
      expect.anything(),
    );
    expect(emitted).toEqual([]);
  });

  test.each([
    ['CONTINUATION_UNAVAILABLE'],
    ['PERSISTENCE_UNCONFIRMED'],
    ['NOT_RESUMABLE'],
    ['UNAUTHORIZED'],
    ['MODEL_ROUTE_NOT_ALLOWED'],
    ['MODEL_UNAVAILABLE'],
    ['LLM_PROVIDER_NOT_FOUND'],
  ])('maps SubagentError code %s through unchanged', async (code) => {
    const subagents = { selectModel: mockReject(subagentError(code)) };
    const ctx = fakeCtx({ subagents }).ctx;
    const res = await dispatchAction(ctx, 'selectChildModel', {
      childSessionId: 'c',
      provider: 'p',
      model: 'm',
    });
    expect(res).toEqual({ ok: false, error: { code, message: expect.any(String) } });
  });

  test('wraps an unknown rejection as UNKNOWN', async () => {
    const subagents = { selectModel: mockReject(new Error('boom')) };
    const ctx = fakeCtx({ subagents }).ctx;
    const res = await dispatchAction(ctx, 'selectChildModel', {
      childSessionId: 'c',
      provider: 'p',
      model: 'm',
    });
    expect(res).toEqual({
      ok: false,
      error: { code: 'UNKNOWN', message: expect.stringContaining('boom') },
    });
  });

  test('without ctx.subagents reports CONTROL_UNAVAILABLE, not a crash', async () => {
    const ctx = fakeCtx({ subagents: undefined }).ctx;
    const res = await dispatchAction(ctx, 'selectChildModel', {
      childSessionId: 'c',
      provider: 'p',
      model: 'm',
    });
    expect(res).toEqual({
      ok: false,
      error: { code: 'CONTROL_UNAVAILABLE', message: expect.any(String) },
    });
  });
});

describe('interruptChild', () => {
  test('calls ctx.subagents.interrupt with user authority', async () => {
    const subagents = { interrupt: mockFn() };
    const ctx = fakeCtx({ subagents }).ctx;
    const res = await dispatchAction(ctx, 'interruptChild', { childSessionId: 'c' });
    expect(res).toEqual({ ok: true, result: { accepted: true } });
    expect(subagents.interrupt).toHaveBeenCalledWith('c', { kind: 'user' });
  });

  test('passes through a SubagentError code thrown by interrupt', async () => {
    const subagents = {
      interrupt: mockFn(() => {
        throw subagentError('UNAUTHORIZED');
      }),
    };
    const ctx = fakeCtx({ subagents }).ctx;
    const res = await dispatchAction(ctx, 'interruptChild', { childSessionId: 'c' });
    expect(res).toEqual({ ok: false, error: { code: 'UNAUTHORIZED', message: expect.any(String) } });
  });

  test('without ctx.subagents reports CONTROL_UNAVAILABLE', async () => {
    const ctx = fakeCtx({ subagents: undefined }).ctx;
    const res = await dispatchAction(ctx, 'interruptChild', { childSessionId: 'c' });
    expect(res).toEqual({
      ok: false,
      error: { code: 'CONTROL_UNAVAILABLE', message: expect.any(String) },
    });
  });
});
