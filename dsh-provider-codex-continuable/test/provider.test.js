import { test, expect } from 'bun:test';
import { PassThrough } from 'node:stream';
import { makeProvider, apply, CONTINUATION_PROMPT } from '../index.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeCodexWire({
  neverEndsTurn = false,
  rejectTurnStartOn = null,
  closeError = null,
} = {}) {
  const wire = {
    threadStarts: [],
    turnStarts: [],
    interruptCalls: 0,
    closeCalls: 0,
    threadId: undefined,
    current: null,
    lastAnswer: '',
    start() {},
    async initialize() {},
    async startThread(cwd) {
      wire.threadId = `thread-${wire.threadStarts.length + 1}`;
      wire.threadStarts.push({ cwd, threadId: wire.threadId });
    },
    startTurn(texts, options = {}) {
      const callNumber = wire.turnStarts.length + 1;
      const record = {
        threadId: wire.threadId,
        input: [...texts],
        model: options.model,
        rejected: false,
      };
      wire.turnStarts.push(record);
      if (rejectTurnStartOn === callNumber) {
        record.rejected = true;
        return Promise.reject(new Error(`turn start rejected #${callNumber}`));
      }
      const completion = deferred();
      wire.current = completion;
      return Promise.resolve({ completed: completion.promise });
    },
    completeTurn(text) {
      if (!wire.current) return;
      const completion = wire.current;
      wire.current = null;
      wire.lastAnswer = text;
      completion.resolve({ status: 'completed', output: text });
    },
    endConversation(text = 'conversation ended') {
      wire.completeTurn(text);
    },
    interrupt() {
      wire.interruptCalls += 1;
      if (!wire.current) return;
      const completion = wire.current;
      wire.current = null;
      completion.resolve({ status: 'interrupted', output: wire.lastAnswer });
    },
    collectOutput() {
      return wire.lastAnswer.trim().length > 0
        ? [{ type: 'text', text: wire.lastAnswer }]
        : [];
    },
    collectDiagnostic() {
      return undefined;
    },
    close() {
      wire.closeCalls += 1;
      if (closeError) throw closeError;
      if (wire.current) {
        const completion = wire.current;
        wire.current = null;
        completion.reject(new Error('wire closed'));
      }
    },
  };
  return wire;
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
  const wire = fakeCodexWire();
  const provider = makeProvider({ wire });
  const run = await provider.start(fakeStartRequest());
  expect(run.result).toBeInstanceOf(Promise);
  expect(provider.capabilities.continuable).toBeUndefined();
  expect(provider.control.listRuns()).toContain(run.id);

  let settled = false;
  run.result.then(() => { settled = true; });

  // turn 1 reaches a natural boundary inside the grace window
  setTimeout(() => wire.completeTurn('first answer'), 10);
  const outcome = await provider.control.requestModelSwitch(
    run.id,
    { provider: 'openai', model: 'other-model' },
    2000,
  );
  expect(outcome).toEqual({ outcome: 'switched' });
  expect(settled).toBe(false); // still one open run after the switch
  expect(wire.interruptCalls).toBe(0);

  // true in-place continuation: same ephemeral thread, no thread/start #2,
  // and a second turn/start carrying the per-turn model override.
  expect(wire.threadStarts).toHaveLength(1);
  expect(wire.turnStarts).toHaveLength(2);
  expect(wire.turnStarts[1].threadId).toBe(wire.turnStarts[0].threadId);
  expect(wire.turnStarts[1].model).toBe('other-model');
  expect(wire.turnStarts[1].input.join('')).toContain(CONTINUATION_PROMPT);

  wire.endConversation('final answer');
  const result = await run.result;
  expect(settled).toBe(true);
  expect(result.stopReason).toBe('completed');
  expect(result.output).toEqual([{ type: 'text', text: 'final answer' }]);
  expect(provider.control.listRuns()).not.toContain(run.id);
});

test('requestModelSwitch hard-stops after the grace timeout if no turn boundary arrives', async () => {
  const wire = fakeCodexWire({ neverEndsTurn: true });
  const provider = makeProvider({ wire });
  const run = await provider.start(fakeStartRequest());

  const outcome = await provider.control.requestModelSwitch(
    run.id,
    { provider: 'a', model: 'b' },
    50,
  );
  expect(outcome.outcome).toBe('hard-stopped');
  expect(outcome.detail).toMatch(/in-flight tool effects may be incomplete/i);
  expect(wire.interruptCalls).toBe(1);
  expect(wire.turnStarts).toHaveLength(2);
  expect(wire.turnStarts[1].threadId).toBe(wire.turnStarts[0].threadId);
  expect(wire.turnStarts[1].model).toBe('b');

  await run.dispose();
  const result = await run.result;
  expect(result.stopReason).toBe('aborted');
});

test('requestModelSwitch waits for a later turn boundary instead of interrupting immediately', async () => {
  const wire = fakeCodexWire({ neverEndsTurn: true });
  const provider = makeProvider({ wire });
  const run = await provider.start(fakeStartRequest());

  setTimeout(() => wire.completeTurn('late boundary'), 20);
  const outcome = await provider.control.requestModelSwitch(
    run.id,
    { provider: 'openai', model: 'next-model' },
    1000,
  );
  expect(outcome).toEqual({ outcome: 'switched' });
  expect(wire.interruptCalls).toBe(0);
  expect(wire.turnStarts[1].model).toBe('next-model');

  wire.completeTurn('continued answer');
  const result = await run.result;
  expect(result.stopReason).toBe('completed');
  expect(result.output).toEqual([{ type: 'text', text: 'continued answer' }]);
});

test('requestModelSwitch finalizes the run as an error result when turn/start rejects', async () => {
  const wire = fakeCodexWire({ rejectTurnStartOn: 2 });
  const provider = makeProvider({ wire });
  const run = await provider.start(fakeStartRequest());

  setTimeout(() => wire.completeTurn('first answer'), 10);
  const outcome = await provider.control.requestModelSwitch(
    run.id,
    { provider: 'openai', model: 'bad-model' },
    1000,
  );
  expect(outcome.outcome).toBe('failed');
  expect(outcome.detail).toContain('turn start rejected');

  const result = await run.result;
  expect(result.stopReason).toBe('error');
  expect(result.diagnostic).toMatch(/failure/i);
  expect(provider.control.listRuns()).not.toContain(run.id);
});

test('requestModelSwitch reports failure for an unknown run id', async () => {
  const provider = makeProvider({ wire: fakeCodexWire() });
  const outcome = await provider.control.requestModelSwitch(
    'missing-run',
    { provider: 'openai', model: 'x' },
    10,
  );
  expect(outcome.outcome).toBe('failed');
  expect(outcome.detail).toMatch(/not found/i);
});

test('dispose closes the wire and terminates the managed child process', async () => {
  const wire = fakeCodexWire();
  const { handle, calls } = fakeSubprocessHandle();
  const provider = makeProvider({ wire, spawn: () => handle });
  const run = await provider.start(fakeStartRequest());

  await run.dispose();
  const result = await run.result;
  expect(wire.closeCalls).toBe(1);
  expect(calls.terminate).toBe(1);
  expect(calls.waitForExit).toBe(1);
  expect(result.stopReason).toBe('aborted');
  expect(provider.control.listRuns()).not.toContain(run.id);
});

test('dispose aggregates teardown failures instead of swallowing them', async () => {
  const wire = fakeCodexWire({ closeError: new Error('wire close failed') });
  const { handle } = fakeSubprocessHandle({ failWait: true });
  const provider = makeProvider({ wire, spawn: () => handle });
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
    'wire close failed',
    'wait failed',
  ]);
  await run.result;
});

test('apply registers a distinct provider without continuable capability and provides agentMonitorCodexControl', async () => {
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

  apply(ctx, { providerName: 'codex-test-continuable' });

  expect(providers).toHaveLength(1);
  expect(providers[0].name).toBe('codex-test-continuable');
  expect(providers[0].capabilities.continuable).toBeUndefined();
  expect(typeof providers[0].start).toBe('function');

  const control = services.get('agentMonitorCodexControl');
  expect(typeof control.listRuns).toBe('function');
  expect(typeof control.requestModelSwitch).toBe('function');
  expect(control.listRuns()).toEqual([]);
  const outcome = await control.requestModelSwitch(
    'missing-run',
    { provider: 'openai', model: 'x' },
    10,
  );
  expect(outcome.outcome).toBe('failed');
});

test('apply defaults the provider name to codex-continuable and rejects bad grace', () => {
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
  expect(providers[0].name).toBe('codex-continuable');
  expect(() => apply(ctx, { disposeGraceMs: 0 })).toThrow(/disposeGraceMs/);
});
