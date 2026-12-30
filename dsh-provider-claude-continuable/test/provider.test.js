import { test, expect } from 'bun:test';
import { PassThrough } from 'node:stream';
import { makeProvider, apply } from '../index.js';

function createMessageStream() {
  const queue = [];
  let ended = false;
  let wake;
  return {
    push(message) {
      if (ended) return;
      queue.push(message);
      if (wake) {
        const resolve = wake;
        wake = undefined;
        resolve();
      }
    },
    end() {
      if (ended) return;
      ended = true;
      if (wake) {
        const resolve = wake;
        wake = undefined;
        resolve();
      }
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift();
          continue;
        }
        if (ended) return;
        await new Promise((resolve) => { wake = resolve; });
      }
    },
  };
}

function resultMessage(text) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: text,
  };
}

function fakeClaudeSdk({
  neverEndsTurn = false,
  setModelError = null,
  closeError = null,
  withSpawn = false,
  interruptEmitsError = false,
} = {}) {
  const stream = createMessageStream();
  const sdk = {
    setModelCalls: [],
    interruptCalls: 0,
    closeCalls: 0,
    receivedPromptTexts: [],
    queryOptions: [],
    spawnedProcess: undefined,
    endConversation() {
      stream.end();
    },
    emitTurnResult(text = 'done') {
      stream.push({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text }] },
      });
      stream.push(resultMessage(text));
    },
    query({ prompt, options }) {
      sdk.queryOptions.push(options);
      if (withSpawn) {
        if (typeof options.spawnClaudeCodeProcess !== 'function') {
          throw new Error('fake sdk expected spawnClaudeCodeProcess');
        }
        sdk.spawnedProcess = options.spawnClaudeCodeProcess({
          command: 'fake-claude',
          args: [],
          cwd: options.cwd,
          env: {},
        });
      }
      void (async () => {
        try {
          for await (const userMessage of prompt) {
            const text = (userMessage?.message?.content ?? [])
              .map((block) => block.text ?? '')
              .join('');
            sdk.receivedPromptTexts.push(text);
            if (neverEndsTurn) continue;
            await Promise.resolve();
            sdk.emitTurnResult(`ok:${text}`);
          }
        } catch {
          // test double: ignore prompt stream teardown errors
        }
      })();
      return {
        async setModel(model) {
          sdk.setModelCalls.push(model);
          if (setModelError) throw setModelError;
        },
        async interrupt() {
          sdk.interruptCalls += 1;
          if (interruptEmitsError) {
            stream.push({
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              result: 'interrupted',
            });
          }
          return { still_queued: [] };
        },
        close() {
          sdk.closeCalls += 1;
          if (closeError) throw closeError;
          stream.end();
        },
        [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
      };
    },
  };
  return sdk;
}

function fakeSubprocessHandle({ failWait = false } = {}) {
  const calls = { terminate: 0, waitForExit: 0 };
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const handle = {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: undefined,
    control: undefined,
    collected: {},
    done,
    terminate() {
      calls.terminate += 1;
      resolveDone({ exitCode: 0, signal: null });
    },
    async waitForExit() {
      calls.waitForExit += 1;
      if (failWait) throw new Error('wait failed');
      return true;
    },
  };
  return { handle, calls };
}

function fakeStartRequest(overrides = {}) {
  return {
    prompt: [{ type: 'text', text: 'do the task' }],
    cwd: process.cwd(),
    parent: {},
    signal: new AbortController().signal,
    ...overrides,
  };
}

test('start() keeps the run pending through requestModelSwitch, then resolves once the conversation ends', async () => {
  const fakeSdk = fakeClaudeSdk();
  const provider = makeProvider({ sdk: fakeSdk });
  const run = await provider.start(fakeStartRequest());
  expect(run.result).toBeInstanceOf(Promise);
  expect(provider.capabilities.continuable).toBeUndefined();
  expect(provider.control.listRuns()).toContain(run.id);

  let settled = false;
  run.result.then(() => { settled = true; });

  const outcome = await provider.control.requestModelSwitch(
    run.id,
    { provider: 'anthropic', model: 'other-model' },
    2000,
  );
  expect(outcome).toEqual({ outcome: 'switched' });
  expect(fakeSdk.setModelCalls).toEqual(['other-model']);
  expect(fakeSdk.interruptCalls).toBe(0);
  expect(settled).toBe(false);

  const result = await run.result;
  expect(settled).toBe(true);
  expect(result.stopReason).toBe('completed');
  expect(result.output[0].text).toContain('Continue the task from where you left off');
  expect(fakeSdk.receivedPromptTexts.length).toBeGreaterThanOrEqual(2);
  expect(provider.control.listRuns()).not.toContain(run.id);
});

test('requestModelSwitch hard-stops after the grace timeout if no turn boundary arrives', async () => {
  const fakeSdk = fakeClaudeSdk({ neverEndsTurn: true });
  const provider = makeProvider({ sdk: fakeSdk });
  const run = await provider.start(fakeStartRequest());

  const outcome = await provider.control.requestModelSwitch(
    run.id,
    { provider: 'a', model: 'b' },
    50,
  );
  expect(outcome.outcome).toBe('hard-stopped');
  expect(outcome.detail).toMatch(/in-flight tool effects may be incomplete/i);
  expect(fakeSdk.interruptCalls).toBe(1);
  expect(fakeSdk.setModelCalls).toEqual(['b']);

  await run.dispose();
  const result = await run.result;
  expect(result.stopReason).toBe('aborted');
});

test('requestModelSwitch waits for a later turn boundary instead of interrupting immediately', async () => {
  const fakeSdk = fakeClaudeSdk({ neverEndsTurn: true });
  const provider = makeProvider({ sdk: fakeSdk });
  const run = await provider.start(fakeStartRequest());

  setTimeout(() => fakeSdk.emitTurnResult('late boundary'), 20);
  const outcome = await provider.control.requestModelSwitch(
    run.id,
    { provider: 'anthropic', model: 'next-model' },
    1000,
  );
  expect(outcome).toEqual({ outcome: 'switched' });
  expect(fakeSdk.interruptCalls).toBe(0);
  expect(fakeSdk.setModelCalls).toEqual(['next-model']);

  fakeSdk.emitTurnResult('final after switch');
  const result = await run.result;
  expect(result.stopReason).toBe('completed');
  expect(result.output).toEqual([{ type: 'text', text: 'final after switch' }]);
});

test('requestModelSwitch finalizes the run as an error result when setModel fails', async () => {
  const fakeSdk = fakeClaudeSdk({ setModelError: new Error('model rejected') });
  const provider = makeProvider({ sdk: fakeSdk });
  const run = await provider.start(fakeStartRequest());

  const outcome = await provider.control.requestModelSwitch(
    run.id,
    { provider: 'anthropic', model: 'bad-model' },
    1000,
  );
  expect(outcome.outcome).toBe('failed');
  expect(outcome.detail).toContain('model rejected');

  const result = await run.result;
  expect(result.stopReason).toBe('error');
  expect(result.diagnostic).toMatch(/failure/i);
  await run.dispose();
});

test('hard-stopped switch ignores the interrupted error_during_execution result and continues', async () => {
  const fakeSdk = fakeClaudeSdk({ neverEndsTurn: true, interruptEmitsError: true });
  const provider = makeProvider({ sdk: fakeSdk });
  const run = await provider.start(fakeStartRequest());

  const outcome = await provider.control.requestModelSwitch(
    run.id,
    { provider: 'anthropic', model: 'next-model' },
    30,
  );
  expect(outcome.outcome).toBe('hard-stopped');
  expect(fakeSdk.interruptCalls).toBe(1);
  expect(fakeSdk.setModelCalls).toEqual(['next-model']);
  // The interrupted error result must not finalize the run; a continuation
  // prompt must have been pushed into the same streaming conversation.
  expect(fakeSdk.receivedPromptTexts.length).toBeGreaterThanOrEqual(2);
  fakeSdk.emitTurnResult('continued ok');
  const result = await run.result;
  expect(result.stopReason).toBe('completed');
  expect(result.output).toEqual([{ type: 'text', text: 'continued ok' }]);
});

test('requestModelSwitch reports failure for an unknown run id', async () => {
  const provider = makeProvider({ sdk: fakeClaudeSdk() });
  const outcome = await provider.control.requestModelSwitch(
    'missing-run',
    { provider: 'anthropic', model: 'x' },
    10,
  );
  expect(outcome.outcome).toBe('failed');
  expect(outcome.detail).toMatch(/not found/i);
});

test('dispose closes the SDK query and terminates the managed child process', async () => {
  const { handle, calls } = fakeSubprocessHandle();
  const fakeSdk = fakeClaudeSdk({ withSpawn: true });
  const provider = makeProvider({
    sdk: fakeSdk,
    spawn: () => handle,
  });
  const run = await provider.start(fakeStartRequest());

  await run.dispose();
  const result = await run.result;
  expect(fakeSdk.closeCalls).toBe(1);
  expect(calls.terminate).toBe(1);
  expect(calls.waitForExit).toBe(1);
  expect(result.stopReason).toBe('aborted');
  expect(provider.control.listRuns()).not.toContain(run.id);
});

test('dispose aggregates teardown failures instead of swallowing them', async () => {
  const { handle } = fakeSubprocessHandle({ failWait: true });
  const fakeSdk = fakeClaudeSdk({
    withSpawn: true,
    closeError: new Error('close failed'),
  });
  const provider = makeProvider({
    sdk: fakeSdk,
    spawn: () => handle,
  });
  const run = await provider.start(fakeStartRequest());

  let failure;
  try {
    await run.dispose();
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toMatch(/teardown/i);
  expect(failure.cause).toBeInstanceOf(AggregateError);
  expect(failure.cause.errors.map((error) => error.message)).toEqual([
    'close failed',
    'wait failed',
  ]);
  fakeSdk.endConversation();
  await run.result;
});

test('apply registers a distinct provider without continuable capability and provides agentMonitorClaudeControl', async () => {
  const providers = [];
  const services = new Map();
  const ctx = {
    subagents: {
      registerProvider(provider) {
        providers.push(provider);
        return () => {};
      },
    },
    subprocess: {
      spawn() {
        throw new Error('should not spawn in registration test');
      },
    },
    provide(name, value) {
      services.set(name, value);
      return () => services.delete(name);
    },
    get(name) {
      return services.get(name);
    },
    effect(fn) {
      return fn();
    },
    logger: { warn() {} },
  };

  apply(ctx, { providerName: 'claude-test-continuable' });

  expect(providers).toHaveLength(1);
  expect(providers[0].name).toBe('claude-test-continuable');
  expect(providers[0].capabilities.continuable).toBeUndefined();
  expect(typeof providers[0].start).toBe('function');

  const control = services.get('agentMonitorClaudeControl');
  expect(typeof control.listRuns).toBe('function');
  expect(typeof control.requestModelSwitch).toBe('function');
  expect(control.listRuns()).toEqual([]);
  const outcome = await control.requestModelSwitch(
    'missing-run',
    { provider: 'anthropic', model: 'x' },
    10,
  );
  expect(outcome.outcome).toBe('failed');
});

test('apply defaults the provider name to claude-continuable and rejects bad grace', () => {
  const providers = [];
  const services = new Map();
  const ctx = {
    subagents: { registerProvider(provider) { providers.push(provider); return () => {}; } },
    subprocess: { spawn() {} },
    provide(name, value) { services.set(name, value); return () => {}; },
    get(name) { return services.get(name); },
    effect(fn) { return fn(); },
    logger: { warn() {} },
  };
  apply(ctx, {});
  expect(providers[0].name).toBe('claude-continuable');
  expect(() => apply(ctx, { disposeGraceMs: 0 })).toThrow(/disposeGraceMs/);
});
