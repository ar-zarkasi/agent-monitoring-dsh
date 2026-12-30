/**
 * Continuable Codex subagent provider over the official app-server wire.
 *
 * Keeps one DSH SubagentRun open across multiple turns on a single ephemeral
 * Codex thread. Exposes a Cordis service (`agentMonitorCodexControl`) for
 * graceful in-place model switches: wait for the current turn's terminal
 * `turn/completed` notification up to a grace period, otherwise send
 * `turn/interrupt`, then start the continuation `turn/start` on the SAME
 * thread carrying the per-turn `model` override (verified by Task 11's spike).
 *
 * The app-server wire is injectable so tests never need a Codex credential or
 * a real child process.
 */

import { randomUUID } from 'node:crypto';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export const name = 'dsh-provider-codex-continuable';
export const inject = ['subagents', 'subprocess'];

const PREFIX = 'dsh-provider-codex-continuable';

export const DEFAULT_PROVIDER_NAME = 'codex-continuable';
export const DEFAULT_DISPOSE_GRACE_MS = 3_000;
export const DEFAULT_MODEL_SWITCH_GRACE_MS = 5_000;
export const DEFAULT_POST_INTERRUPT_GRACE_MS = 1_000;
export const HARD_STOP_DETAIL =
  'turn aborted before boundary; in-flight tool effects may be incomplete';

/** Continuation turn the provider starts on the same thread after a switch. */
export const CONTINUATION_PROMPT = 'Continue the task from where you left off.';

export const CODEX_PERMISSION_MODES = Object.freeze([
  'never',
  'approve-for-me',
  'dangerously-bypass-approvals-and-sandbox',
]);

export const DEFAULT_CODEX_PERMISSION_MODE = 'never';

export const NO_START_CAPABILITIES = Object.freeze({
  agentOptions: false,
  agentPreset: false,
  depthLimit: false,
});

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MAX_DIAGNOSTIC_BYTES = 4_096;
const DIAGNOSTIC_SUFFIX = '\n[diagnostic truncated]';

const THREAD_PERMISSION_PARAMS = Object.freeze({
  never: { approvalPolicy: 'never' },
  'approve-for-me': {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'auto_review',
    sandbox: 'workspace-write',
  },
  'dangerously-bypass-approvals-and-sandbox': {
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
  },
});

function thrown(value) {
  return value instanceof Error ? value : new Error(String(value));
}

function deferred() {
  let resolveFn;
  let rejectFn;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolveFn = resolvePromise;
    rejectFn = rejectPromise;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function subagentError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function assertPositiveFinite(prefix, fieldName, value) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${prefix}: ${fieldName} must be a positive finite number`);
  }
}

function isEnterableDirectory(path) {
  try {
    if (!statSync(path).isDirectory()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function assertUsableCwd(prefix, label, cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
    throw subagentError(`${prefix}: ${label} must be an absolute path: ${cwd}`, 'INVALID_CWD');
  }
  if (!isEnterableDirectory(cwd)) {
    throw subagentError(`${prefix}: ${label} is not an accessible directory: ${cwd}`, 'INVALID_CWD');
  }
  return cwd;
}

function failureDiagnostic(facts) {
  const fields = [
    'product: Codex',
    `stage: ${facts.stage}`,
    `category: ${facts.category}`,
  ];
  if (facts.httpStatus !== undefined) {
    fields.push(`HTTP status: ${facts.httpStatus}`);
  }
  const exitCode = facts.outcome?.exitCode;
  if (exitCode !== null && exitCode !== undefined) {
    fields.push(`exit code: ${exitCode}`);
  }
  const signal = facts.outcome?.signal;
  if (signal !== null && signal !== undefined) {
    fields.push(`signal: ${signal}`);
  }
  return `Product subagent failure (${fields.join('; ')})`;
}

class CodexRunFailure extends Error {
  constructor(facts, cause) {
    super(
      `${PREFIX}: ${failureDiagnostic(facts)}`,
      cause === undefined ? undefined : { cause },
    );
    this.name = 'CodexRunFailure';
    this.facts = facts;
  }
}

function errorDetail(error) {
  if (error instanceof CodexRunFailure && error.cause instanceof Error) {
    return `${error.message}: ${error.cause.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function limitDiagnostic(diagnostic) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const bytes = encoder.encode(diagnostic);
  if (bytes.byteLength <= MAX_DIAGNOSTIC_BYTES) return diagnostic;
  const suffixBytes = encoder.encode(DIAGNOSTIC_SUFFIX).byteLength;
  let prefixBytes = MAX_DIAGNOSTIC_BYTES - suffixBytes;
  while ((bytes[prefixBytes] & 0b1100_0000) === 0b1000_0000) prefixBytes -= 1;
  return decoder.decode(bytes.subarray(0, prefixBytes)) + DIAGNOSTIC_SUFFIX;
}

/**
 * Validate and preserve the task before crossing the process boundary.
 * Mirrors the shipped Codex provider's text-only prompt rule.
 */
function textTask(prompt) {
  if (!Array.isArray(prompt) || prompt.length === 0) {
    throw new Error(`${PREFIX}: the task must contain only text blocks`);
  }
  const texts = [];
  for (const block of prompt) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') {
      throw new Error(`${PREFIX}: the task must contain only text blocks`);
    }
    texts.push(block.text);
  }
  if (texts.every((text) => text.trim().length === 0)) {
    throw new Error(`${PREFIX}: the task must not be empty`);
  }
  return texts;
}

function normalizeGrace(graceMs) {
  if (graceMs === undefined) return DEFAULT_MODEL_SWITCH_GRACE_MS;
  if (typeof graceMs !== 'number' || !Number.isFinite(graceMs) || graceMs < 0) return undefined;
  if (graceMs > MAX_TIMER_DELAY_MS) return undefined;
  return graceMs;
}

/* ------------------------------------------------------------------ *
 * Minimal JSON-RPC 2.0 line transport (adapted from dsh-sdk-protocol).
 * Newline-delimited frames over byte streams; no external dependency so
 * the bundle test suite runs standalone.
 * ------------------------------------------------------------------ */

class JsonRpcResponseError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'JsonRpcResponseError';
    this.code = code;
    this.data = data;
  }
}

function abortTransportError(reason) {
  return reason instanceof Error ? reason : new Error(`JSON-RPC request aborted: ${String(reason)}`);
}

class JsonRpcLineTransport {
  constructor(input, output) {
    this.input = input;
    this.output = output;
    this.buffer = '';
    this.failure = undefined;
    this.decoder = new StringDecoder('utf8');
    this.started = false;
    this.requestHandler = undefined;
    this.notificationHandler = undefined;
    this.pending = new Map();
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.input.on('data', this.onData);
    this.input.on('error', this.onInputError);
    this.input.on('end', this.onInputEnd);
  }

  close() {
    this.input.off('data', this.onData);
    this.input.off('error', this.onInputError);
    this.input.off('end', this.onInputEnd);
    this.failPending(new Error('JSON-RPC transport closed'));
  }

  onRequest(handler) {
    this.requestHandler = handler;
  }

  onNotification(handler) {
    this.notificationHandler = handler;
  }

  request(method, params, signal) {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    const id = `req_${randomUUID().replaceAll('-', '')}`;
    const message = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolvePromise, rejectPromise) => {
      let detach = () => {};
      if (signal !== undefined) {
        if (signal.aborted) {
          rejectPromise(abortTransportError(signal.reason));
          return;
        }
        const onAbort = () => {
          this.pending.delete(id);
          rejectPromise(abortTransportError(signal.reason));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        detach = () => { signal.removeEventListener('abort', onAbort); };
      }
      this.pending.set(id, {
        resolve: (value) => { detach(); resolvePromise(value); },
        reject: (error) => { detach(); rejectPromise(error); },
      });
      try {
        this.write(message);
      } catch (error) {
        this.pending.delete(id);
        detach();
        rejectPromise(thrown(error));
      }
    });
  }

  notify(method, params) {
    this.write(params === undefined
      ? { jsonrpc: '2.0', method }
      : { jsonrpc: '2.0', method, params });
  }

  flush() {
    return new Promise((resolvePromise, rejectPromise) => {
      this.output.write('', (error) => {
        if (error) rejectPromise(error);
        else resolvePromise();
      });
    });
  }

  write(message) {
    if (this.failure !== undefined) throw this.failure;
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  failPending(error) {
    if (this.failure === undefined) this.failure = error;
    const failure = this.failure;
    for (const pending of this.pending.values()) pending.reject(failure);
    this.pending.clear();
  }

  onData = (chunk) => {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this.drainLines();
  };

  onInputError = (error) => {
    this.failPending(thrown(error));
  };

  onInputEnd = () => {
    this.buffer += this.decoder.end();
    this.drainLines();
    this.failPending(new Error('JSON-RPC input closed'));
  };

  drainLines() {
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      void this.handleLine(line);
    }
  }

  async handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    const frame = message;
    const id = frame.id;
    const method = frame.method;
    if ((typeof id === 'string' || typeof id === 'number') && typeof method === 'string') {
      const params = frame.params !== null && typeof frame.params === 'object' && !Array.isArray(frame.params)
        ? frame.params
        : {};
      try {
        const handler = this.requestHandler;
        if (handler === undefined) throw new Error(`JSON-RPC request handler missing for ${method}`);
        const result = await handler(method, params);
        this.write({ jsonrpc: '2.0', id, result: result === undefined ? null : result });
      } catch (error) {
        try {
          this.write({
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: thrown(error).message },
          });
        } catch {
          // transport already closed
        }
      }
      return;
    }
    if ((typeof id === 'string' || typeof id === 'number') && method === undefined) {
      const pending = this.pending.get(id);
      if (pending === undefined) return;
      this.pending.delete(id);
      if (frame.error !== undefined && frame.error !== null && typeof frame.error === 'object') {
        pending.reject(new JsonRpcResponseError(
          typeof frame.error.code === 'number' ? frame.error.code : undefined,
          typeof frame.error.message === 'string' ? frame.error.message : 'JSON-RPC error',
          frame.error.data,
        ));
      } else {
        pending.resolve(frame.result);
      }
      return;
    }
    if (typeof method === 'string') {
      const params = frame.params !== null && typeof frame.params === 'object' && !Array.isArray(frame.params)
        ? frame.params
        : {};
      try {
        this.notificationHandler?.(method, params);
      } catch {
        // notifications must not crash the reader loop
      }
    }
  }
}

/* ------------------------------------------------------------------ *
 * Codex app-server 0.153.4 product wire (adapted from shipped wire.ts),
 * extended for multiple turns on one thread and a per-turn model override.
 * ------------------------------------------------------------------ */

function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`subagent-codex: app-server returned invalid ${label}`);
  }
  return value;
}

function string(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`subagent-codex: app-server returned invalid ${label}`);
  }
  return value;
}

function unattendedDecision(params) {
  const available = params.availableDecisions;
  if (available === undefined || available === null) return 'decline';
  if (Array.isArray(available)) {
    if (available.includes('cancel')) return 'cancel';
    if (available.includes('decline')) return 'decline';
  }
  throw new Error('subagent-codex: app-server offered no unattended approval decision');
}

function numericHttpStatus(value) {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= 0
    && value <= 65_535
    ? value
    : undefined;
}

function objectFailureInfo(value) {
  const keys = Object.keys(value);
  const category = keys[0];
  if (keys.length !== 1 || category === undefined) {
    return { category: 'unknown' };
  }
  const detail = value[category];
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) {
    return { category: 'unknown' };
  }
  const fields = detail;
  switch (category) {
    case 'httpConnectionFailed':
    case 'responseStreamConnectionFailed':
    case 'responseStreamDisconnected':
    case 'responseTooManyFailedAttempts': {
      const httpStatus = numericHttpStatus(fields.httpStatusCode);
      return httpStatus === undefined
        ? { category: 'transport' }
        : { category: 'transport', httpStatus };
    }
    case 'activeTurnNotSteerable':
      return { category: 'product-error' };
    default:
      return { category: 'unknown' };
  }
}

function failureInfo(turn) {
  if (turn.status !== 'failed') return { category: 'unknown' };
  const error = turn.error;
  if (error === null || typeof error !== 'object' || Array.isArray(error)) {
    return { category: 'unknown' };
  }
  const info = error.codexErrorInfo;
  if (typeof info === 'string') {
    switch (info) {
      case 'contextWindowExceeded':
        return { category: 'limit', maxTokens: true };
      case 'sessionBudgetExceeded':
      case 'usageLimitExceeded':
        return { category: 'limit' };
      case 'serverOverloaded':
      case 'internalServerError':
        return { category: 'service' };
      case 'cyberPolicy':
      case 'misalignmentPolicyViolation':
      case 'unauthorized':
        return { category: 'access-policy' };
      case 'badRequest':
      case 'threadRollbackFailed':
      case 'other':
        return { category: 'product-error' };
      case 'sandboxError':
        return { category: 'access-policy', sandboxFailure: true };
      default:
        return { category: 'unknown' };
    }
  }
  return info !== null && typeof info === 'object' && !Array.isArray(info)
    ? objectFailureInfo(info)
    : { category: 'unknown' };
}

function unattendedDiagnostic(mode, request, decision, reason) {
  return `Codex unattended decision (mode: ${mode}; request: ${request}; decision: ${decision}): ${reason}`;
}

async function raceAbort(pending, signal) {
  if (signal.aborted) {
    void pending.catch(() => {});
    throw abortTransportError(signal.reason);
  }
  let rejectAbort;
  const aborted = new Promise((_, reject) => { rejectAbort = reject; });
  const onAbort = () => { rejectAbort(abortTransportError(signal.reason)); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

class CodexAppServerWire {
  constructor(input, output, permissionMode = DEFAULT_CODEX_PERMISSION_MODE, model) {
    this.input = input;
    this.output = output;
    this.permissionMode = permissionMode;
    this.model = model;
    this.transport = new JsonRpcLineTransport(input, output);
    this.fatal = deferred();
    void this.fatal.promise.catch(() => {});
    this.threadId = undefined;
    this.turnId = undefined;
    this.pendingTurnId = undefined;
    this.turnCompletion = undefined;
    this.earlyTurnNotifications = [];
    this.lastFinalAnswer = undefined;
    this.lastPartialAnswer = undefined;
    this.lastUnphasedAnswer = undefined;
    this.diagnostic = undefined;
    this.failure = undefined;
    this.diagnosticOrder = 0;
    this.observationOrder = 0;
    this.pendingDiagnostic = undefined;
    this.inputEnded = false;
    this.terminalObserved = false;
    this.closed = false;

    this.transport.onRequest((method, params) => this.handleServerRequest(method, params));
    this.transport.onNotification((method, params) => {
      try {
        this.handleNotification(method, params);
      } catch (error) {
        this.fail(thrown(error));
      }
    });
    this.input.on('error', this.onInputError);
    this.input.on('end', this.onInputEnd);
    this.output.on('error', this.onOutputError);
  }

  start() {
    this.transport.start();
  }

  endedBeforeTerminal() {
    return this.inputEnded && !this.terminalObserved;
  }

  async initialize(signal) {
    object(await this.guarded(this.transport.request('initialize', {
      clientInfo: {
        name: 'deepseek-harness',
        title: 'DeepSeek Harness',
        version: '0.0.1',
      },
      capabilities: {
        experimentalApi: false,
        requestAttestation: false,
      },
    }, signal), signal), 'initialize response');
    this.transport.notify('initialized');
    await this.guarded(this.transport.flush(), signal);
  }

  async startThread(cwd, signal) {
    const response = object(await this.guarded(this.transport.request('thread/start', {
      cwd,
      ephemeral: true,
      ...(this.model === undefined ? {} : { model: this.model }),
      ...THREAD_PERMISSION_PARAMS[this.permissionMode],
    }, signal), signal), 'thread/start response');
    const thread = object(response.thread, 'thread/start thread');
    const id = string(thread.id, 'thread/start thread id');
    if (thread.ephemeral !== true) {
      throw new Error('subagent-codex: app-server did not create an ephemeral thread');
    }
    this.threadId = id;
  }

  /**
   * Submit one turn and return a handle whose `completed` promise resolves on
   * the authoritative terminal turn/completed notification.
   * @param texts - already validated task text blocks.
   * @param options - local cancellation and optional per-turn model override.
   */
  async startTurn(texts, options = {}) {
    const { signal, model } = options;
    const completion = deferred();
    this.turnCompletion = completion;
    this.turnId = undefined;
    this.pendingTurnId = undefined;
    this.earlyTurnNotifications = [];
    this.pendingDiagnostic = undefined;
    this.lastFinalAnswer = undefined;
    this.lastPartialAnswer = undefined;
    this.lastUnphasedAnswer = undefined;
    this.terminalObserved = false;

    const threadId = this.threadId;
    if (threadId === undefined) {
      throw new Error('subagent-codex: turn/start requires a thread');
    }
    const params = {
      threadId,
      input: texts.map((text) => ({ type: 'text', text, text_elements: [] })),
    };
    if (model !== undefined) params.model = model;

    let response;
    try {
      response = object(
        await this.guarded(this.transport.request('turn/start', params, signal), signal),
        'turn/start response',
      );
    } catch (error) {
      this.recordFailure({ stage: 'turn-start', category: 'unknown' });
      throw error;
    }
    let turn;
    try {
      turn = object(response.turn, 'turn/start turn');
    } catch (error) {
      this.recordFailure({ stage: 'turn-start', category: 'unknown' });
      throw error;
    }
    this.commitTurnId(string(turn.id, 'turn/start turn id'));

    const completed = Promise.race([
      completion.promise,
      this.fatal.promise,
    ]).then(({ params: completedParams, order }) => (
      this.terminalResult(completedParams.turn, order)
    ));
    return { completed };
  }

  terminalResult(rawTurn, order) {
    const turn = object(rawTurn, 'turn/completed turn');
    const status = String(turn.status);
    if (!['completed', 'interrupted', 'failed'].includes(status)) {
      throw new Error(`subagent-codex: app-server returned invalid terminal turn status ${status}`);
    }
    if (status === 'completed') {
      const output = this.collectOutputText();
      if (output.trim().length === 0) {
        const facts = { stage: 'turn', category: 'invalid-result' };
        this.recordFailure(facts);
        return {
          status: 'failed',
          output: '',
          facts,
          error: new Error('subagent-codex: Codex completed without an answer'),
        };
      }
      return { status: 'completed', output };
    }
    if (status === 'interrupted') {
      return { status: 'interrupted', output: this.collectOutputText() };
    }
    const parsed = failureInfo(turn);
    const facts = parsed.httpStatus === undefined
      ? { stage: 'turn', category: parsed.category }
      : { stage: 'turn', category: parsed.category, httpStatus: parsed.httpStatus };
    this.recordFailure(facts);
    if (parsed.maxTokens) {
      return { status: 'max-tokens', output: this.collectOutputText() };
    }
    if (parsed.sandboxFailure) {
      this.recordDiagnostic('sandbox execution', 'failed', 'Codex reported a sandbox failure', order);
    }
    return {
      status: 'failed',
      output: this.collectOutputText(),
      facts,
      error: new Error(`subagent-codex: Codex turn ended with status failed: ${parsed.category}`),
    };
  }

  /** Best-effort remote cancellation; local settlement remains authoritative. */
  interrupt() {
    if (this.threadId === undefined || this.turnId === undefined || this.closed) return;
    void this.transport.request('turn/interrupt', {
      threadId: this.threadId,
      turnId: this.turnId,
    }).catch(() => {});
  }

  collectOutputText() {
    const selected = this.lastFinalAnswer ?? this.lastPartialAnswer ?? this.lastUnphasedAnswer;
    return selected ?? '';
  }

  collectOutput() {
    const text = this.collectOutputText();
    return text.trim().length > 0 ? [{ type: 'text', text }] : [];
  }

  collectDiagnostic() {
    return this.diagnostic;
  }

  collectFailure() {
    return this.failure;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.input.off('end', this.onInputEnd);
    this.input.off('error', this.onInputError);
    this.output.off('error', this.onOutputError);
    this.transport.close();
    this.fail(new Error('subagent-codex: app-server wire closed'));
  }

  async guarded(pending, signal) {
    const withFatal = Promise.race([this.fatal.promise, pending]);
    return signal === undefined ? withFatal : raceAbort(withFatal, signal);
  }

  fail(error) {
    this.fatal.reject(error);
  }

  onInputError = (error) => {
    this.fail(thrown(error));
  };

  onOutputError = (error) => {
    this.fail(thrown(error));
  };

  onInputEnd = () => {
    this.inputEnded = true;
    this.fail(new Error('subagent-codex: app-server protocol stream closed'));
  };

  observePendingTurnId(id) {
    if (this.turnCompletion === undefined) {
      throw new Error('subagent-codex: app-server referenced a turn before turn/start');
    }
    if (this.pendingTurnId !== undefined && this.pendingTurnId !== id) {
      throw new Error('subagent-codex: app-server referenced conflicting turns');
    }
    this.pendingTurnId = id;
  }

  commitTurnId(id) {
    if (this.pendingTurnId !== undefined && this.pendingTurnId !== id) {
      throw new Error('subagent-codex: turn/start response did not match the active turn');
    }
    this.turnId = id;
    const pendingDiagnostic = this.pendingDiagnostic;
    this.pendingDiagnostic = undefined;
    if (pendingDiagnostic !== undefined) {
      this.recordDiagnostic(
        pendingDiagnostic.request,
        pendingDiagnostic.decision,
        pendingDiagnostic.reason,
        pendingDiagnostic.order,
      );
    }
    const notifications = this.earlyTurnNotifications.splice(0);
    for (const notification of notifications) {
      this.handleNotification(notification.method, notification.params, notification.order);
    }
  }

  validateRunIds(params, nullableTurn = false) {
    if (params.threadId !== this.threadId) {
      throw new Error('subagent-codex: app-server request referenced another thread');
    }
    if (nullableTurn && params.turnId === null) return false;
    const id = string(params.turnId, 'server request turn id');
    if (this.turnId === undefined) {
      this.observePendingTurnId(id);
      return true;
    }
    if (id !== this.turnId) {
      throw new Error('subagent-codex: app-server request referenced another turn');
    }
    return false;
  }

  recordRequestDiagnostic(provisional, request, decision, reason) {
    const order = this.nextObservationOrder();
    if (provisional) {
      this.pendingDiagnostic = { order, request, decision, reason };
      return;
    }
    this.recordDiagnostic(request, decision, reason, order);
  }

  recordDiagnostic(request, decision, reason, order = this.nextObservationOrder()) {
    if (order < this.diagnosticOrder) return;
    this.diagnosticOrder = order;
    this.diagnostic = unattendedDiagnostic(this.permissionMode, request, decision, reason);
  }

  recordFailure(facts) {
    this.failure = facts;
  }

  nextObservationOrder() {
    this.observationOrder += 1;
    return this.observationOrder;
  }

  recordDeclinedItem(item, order) {
    if (item.type === 'commandExecution' && item.status === 'declined') {
      this.recordDiagnostic(
        'command execution',
        'declined',
        'Codex declined the command under the selected permission mode',
        order,
      );
      return true;
    }
    if (item.type === 'fileChange' && item.status === 'declined') {
      this.recordDiagnostic(
        'file change',
        'declined',
        'Codex declined the file change under the selected permission mode',
        order,
      );
      return true;
    }
    return false;
  }

  handleServerRequest(method, params) {
    try {
      switch (method) {
        case 'item/commandExecution/requestApproval': {
          const provisional = this.validateRunIds(params);
          const decision = unattendedDecision(params);
          this.recordRequestDiagnostic(
            provisional,
            'command approval',
            decision === 'cancel' ? 'cancelled' : 'declined',
            'the provider does not grant interactive approval',
          );
          return Promise.resolve({ decision });
        }
        case 'item/fileChange/requestApproval': {
          const provisional = this.validateRunIds(params);
          const decision = unattendedDecision(params);
          this.recordRequestDiagnostic(
            provisional,
            'file approval',
            decision === 'cancel' ? 'cancelled' : 'declined',
            'the provider does not grant interactive approval',
          );
          return Promise.resolve({ decision });
        }
        case 'item/permissions/requestApproval':
          this.recordRequestDiagnostic(
            this.validateRunIds(params),
            'permission grant',
            'denied',
            'the provider grants no additional turn permissions',
          );
          return Promise.resolve({ permissions: {}, scope: 'turn' });
        case 'item/tool/requestUserInput':
          this.recordRequestDiagnostic(
            this.validateRunIds(params),
            'user input',
            'empty response',
            'the provider does not collect interactive answers',
          );
          return Promise.resolve({ answers: {} });
        case 'mcpServer/elicitation/request':
          this.recordRequestDiagnostic(
            this.validateRunIds(params, true),
            'MCP elicitation',
            'declined',
            'the provider does not collect interactive MCP input',
          );
          return Promise.resolve({ action: 'decline', content: null, _meta: null });
        default:
          throw new Error(`subagent-codex: unsupported app-server request ${JSON.stringify(method)}`);
      }
    } catch (error) {
      const normalized = thrown(error);
      this.fail(normalized);
      return Promise.reject(normalized);
    }
  }

  handleNotification(method, params, order) {
    if (method === 'turn/started') {
      const threadId = string(params.threadId, 'turn/started thread id');
      if (threadId !== this.threadId) return;
      const turn = object(params.turn, 'turn/started turn');
      if (this.turnCompletion !== undefined && this.turnId === undefined) {
        this.observePendingTurnId(string(turn.id, 'turn/started turn id'));
      }
      return;
    }
    if (method === 'item/completed') {
      const threadId = string(params.threadId, 'item/completed thread id');
      if (threadId !== this.threadId) return;
      const id = string(params.turnId, 'item/completed turn id');
      if (this.turnId === undefined) {
        if (this.turnCompletion !== undefined) {
          this.observePendingTurnId(id);
          this.earlyTurnNotifications.push({
            method,
            params,
            order: this.nextObservationOrder(),
          });
        }
        return;
      }
      if (id !== this.turnId) return;
      const item = object(params.item, 'item/completed item');
      if (this.recordDeclinedItem(item, order)) return;
      if (item.type !== 'agentMessage') return;
      const text = typeof item.text === 'string'
        ? item.text
        : (() => { throw new Error('subagent-codex: app-server returned an invalid agent message'); })();
      if (item.phase === 'final_answer') {
        this.lastFinalAnswer = text;
      } else if (item.phase === 'partial_answer') {
        this.lastPartialAnswer = text;
      } else if (item.phase === null) {
        this.lastUnphasedAnswer = text;
      } else if (item.phase !== 'commentary') {
        throw new Error(`subagent-codex: app-server returned an unknown agent message phase ${JSON.stringify(item.phase)}`);
      }
      return;
    }
    if (method !== 'turn/completed') return;
    const threadId = string(params.threadId, 'turn/completed thread id');
    if (threadId !== this.threadId) return;
    const turn = object(params.turn, 'turn/completed turn');
    const id = string(turn.id, 'turn/completed turn id');
    const completion = this.turnCompletion;
    if (completion === undefined) return;
    if (this.turnId === undefined) {
      this.observePendingTurnId(id);
      this.earlyTurnNotifications.push({
        method,
        params,
        order: this.nextObservationOrder(),
      });
      return;
    }
    if (id !== this.turnId) return;
    this.terminalObserved = true;
    if (!['completed', 'interrupted', 'failed'].includes(String(turn.status))) {
      throw new Error(`subagent-codex: app-server returned invalid terminal turn status ${String(turn.status)}`);
    }
    completion.resolve({
      params,
      order: order ?? this.nextObservationOrder(),
    });
  }
}

/* ------------------------------------------------------------------ *
 * Process disposal (same rigor as shipped dsh-subagent-codex/run.ts).
 * ------------------------------------------------------------------ */

function codexAppServerArgv() {
  const require = createRequire(import.meta.url);
  const manifestPath = require.resolve('@openai/codex/package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.codex;
  if (typeof bin !== 'string' || bin.length === 0) {
    throw new Error(`${PREFIX}: @openai/codex package manifest has no codex bin`);
  }
  const binPath = resolve(dirname(manifestPath), bin);
  return [process.execPath, binPath, 'app-server', '--stdio'];
}

/**
 * Close the private wire, terminate the managed range, and wait for the
 * subprocess owner to prove it is quiescent. Copied from shipped
 * `disposeCodexChild`, aggregating cleanup failures like Task 12.
 */
async function disposeCodexChild(wire, child) {
  const failures = [];
  let outcome;
  if (child !== undefined) {
    void child.done.then(
      (value) => { outcome = value; },
      () => {},
    );
  }
  try {
    wire?.close();
  } catch (error) {
    failures.push(thrown(error));
  }

  if (child !== undefined) {
    try {
      child.stdin?.end();
    } catch {
      // a concurrently closed stdin does not change range ownership
    }
    child.terminate();
    try {
      await child.waitForExit();
    } catch (error) {
      failures.push(thrown(error));
    }
    try {
      await child.done;
    } catch {
      // process failure is already observed by the run's processFailure race
    }
  }

  if (failures.length > 0) {
    const facts = { stage: 'teardown', category: 'unknown', outcome };
    const cause = failures.length === 1
      ? failures[0]
      : new AggregateError(failures, 'Codex teardown failures');
    throw new CodexRunFailure(facts, cause);
  }
}

function createRunHandle(parts) {
  let disposal;
  return {
    id: parts.id,
    result: parts.result,
    dispose() {
      if (disposal !== undefined) return disposal;
      parts.signal.removeEventListener('abort', parts.onAbort);
      parts.requestCancel();
      disposal = parts.teardown();
      return disposal;
    },
  };
}

/* ------------------------------------------------------------------ *
 * Run state machine.
 * ------------------------------------------------------------------ */

function collectOutputBlocks(state) {
  if (typeof state.lastAnswer === 'string' && state.lastAnswer.trim().length > 0) {
    return [{ type: 'text', text: state.lastAnswer }];
  }
  try {
    const fromWire = state.wire.collectOutput?.();
    if (Array.isArray(fromWire)) return fromWire;
    if (typeof fromWire === 'string' && fromWire.trim().length > 0) {
      return [{ type: 'text', text: fromWire }];
    }
  } catch {
    // best effort on teardown/failure
  }
  return [];
}

function resolveResult(state, result) {
  if (state.resultResolved) return;
  state.resultResolved = true;
  state.closed = true;
  state.resultDeferred.resolve(result);
}

function notifyBoundary(state, event) {
  const waiters = [...state.boundaryWaiters];
  state.boundaryWaiters.clear();
  for (const waiter of waiters) waiter(event);
}

function waitForBoundary(state, graceMs) {
  if (state.failure !== undefined) {
    return Promise.resolve({ kind: 'failed', error: state.failure });
  }
  if (state.closed || state.disposed) {
    return Promise.resolve({ kind: 'closed' });
  }
  if (!state.turnInFlight) {
    return Promise.resolve({ kind: 'boundary', status: 'completed' });
  }
  return new Promise((resolvePromise) => {
    let settled = false;
    let timer;
    const finish = (event) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      state.boundaryWaiters.delete(finish);
      resolvePromise(event);
    };
    timer = setTimeout(() => finish({ kind: 'timeout' }), graceMs);
    state.boundaryWaiters.add(finish);
  });
}

function failRun(state, failureOrFacts, cause) {
  if (state.failure !== undefined) return state.failure;
  const failure = failureOrFacts instanceof CodexRunFailure
    ? failureOrFacts
    : new CodexRunFailure(
      failureOrFacts,
      cause === undefined ? undefined : thrown(cause),
    );
  state.failure = failure;
  state.closed = true;
  let diagnostic = failureDiagnostic(failure.facts);
  const wireDiagnostic = state.wire.collectDiagnostic?.();
  if (typeof wireDiagnostic === 'string' && wireDiagnostic.length > 0) {
    diagnostic = `${diagnostic}\n${wireDiagnostic}`;
  }
  state.diagnostic = diagnostic;
  notifyBoundary(state, { kind: 'failed', error: failure });
  try {
    state.reportFailure?.(failure, 'error');
  } catch {
    // diagnostic sink cannot replace the product failure
  }
  resolveResult(state, {
    output: collectOutputBlocks(state),
    diagnostic: limitDiagnostic(diagnostic),
    stopReason: 'error',
  });
  return failure;
}

function requestCancel(state) {
  if (state.runAbort.signal.aborted) return;
  state.runAbort.abort(new Error(`${PREFIX}: run cancelled locally`));
  state.switchPending = false;
  try {
    state.wire.interrupt();
  } catch {
    // local settlement remains authoritative
  }
  notifyBoundary(state, { kind: 'closed' });
  if (!state.resultResolved) {
    resolveResult(state, {
      output: collectOutputBlocks(state),
      stopReason: 'aborted',
    });
  }
}

function onTurnTerminal(state, terminal) {
  state.turnInFlight = false;
  state.turnHandle = undefined;
  if (state.disposed || state.runAbort.signal.aborted) {
    notifyBoundary(state, { kind: 'closed' });
    if (!state.resultResolved) {
      resolveResult(state, {
        output: collectOutputBlocks(state),
        stopReason: 'aborted',
      });
    }
    return;
  }
  if (state.failure !== undefined) {
    notifyBoundary(state, { kind: 'failed', error: state.failure });
    return;
  }
  const status = terminal?.status;
  if (status === 'completed' || status === 'max-tokens') {
    const outputText = typeof terminal.output === 'string' ? terminal.output : '';
    if (status === 'completed' && outputText.trim().length === 0) {
      failRun(
        state,
        { stage: 'turn', category: 'invalid-result' },
        new Error('subagent-codex: Codex completed without an answer'),
      );
      return;
    }
    if (outputText.length > 0) state.lastAnswer = outputText;
    notifyBoundary(state, { kind: 'boundary', status });
    if (state.switchPending) return;
    resolveResult(state, {
      output: outputText.length > 0 ? [{ type: 'text', text: outputText }] : [],
      stopReason: status === 'max-tokens' ? 'max-tokens' : 'completed',
    });
    return;
  }
  if (status === 'interrupted') {
    if (typeof terminal.output === 'string' && terminal.output.trim().length > 0) {
      state.lastAnswer = terminal.output;
    }
    notifyBoundary(state, { kind: 'boundary', status: 'interrupted' });
    if (state.switchPending) return;
    if (state.runAbort.signal.aborted) {
      resolveResult(state, {
        output: collectOutputBlocks(state),
        stopReason: 'aborted',
      });
      return;
    }
    failRun(
      state,
      { stage: 'turn', category: 'unknown' },
      new Error('subagent-codex: Codex turn ended with status interrupted'),
    );
    return;
  }
  if (status === 'failed') {
    const facts = terminal.facts ?? { stage: 'turn', category: 'unknown' };
    const error = terminal.error instanceof Error
      ? terminal.error
      : new Error('subagent-codex: Codex turn ended with status failed');
    failRun(state, facts, error);
    return;
  }
  failRun(
    state,
    { stage: 'turn', category: 'unknown' },
    new Error(`subagent-codex: Codex returned unknown terminal status ${String(status)}`),
  );
}

function onTurnError(state, error) {
  state.turnInFlight = false;
  state.turnHandle = undefined;
  if (state.disposed) {
    notifyBoundary(state, { kind: 'closed' });
    return;
  }
  if (state.runAbort.signal.aborted) {
    notifyBoundary(state, { kind: 'closed' });
    if (!state.resultResolved) {
      resolveResult(state, {
        output: collectOutputBlocks(state),
        stopReason: 'aborted',
      });
    }
    return;
  }
  if (state.failure !== undefined) {
    notifyBoundary(state, { kind: 'failed', error: state.failure });
    return;
  }
  if (error instanceof CodexRunFailure) {
    failRun(state, error);
    return;
  }
  failRun(state, { stage: 'turn', category: 'unknown' }, error);
}

async function beginTurn(state, texts, model) {
  if (state.closed || state.disposed || state.failure !== undefined) {
    throw new Error(`${PREFIX}: run not found or no longer live`);
  }
  state.turnInFlight = true;
  let handle;
  try {
    const options = { signal: state.runAbort.signal };
    if (model !== undefined) options.model = model;
    handle = await state.wire.startTurn(texts, options);
  } catch (error) {
    state.turnInFlight = false;
    throw error;
  }
  state.turnHandle = handle;
  if (!handle || typeof handle.completed?.then !== 'function') {
    state.turnInFlight = false;
    throw new Error(`${PREFIX}: Codex wire returned an invalid turn handle`);
  }
  handle.completed.then(
    (terminal) => { onTurnTerminal(state, terminal); },
    (error) => { onTurnError(state, error); },
  );
  return handle;
}

async function performModelSwitch(state, model, graceMs) {
  if (state.closed || state.disposed) {
    return { outcome: 'failed', detail: 'run not found or no longer live' };
  }
  if (state.failure !== undefined) {
    return { outcome: 'failed', detail: errorDetail(state.failure) };
  }
  state.switchPending = true;
  let hardStopped = false;
  try {
    if (state.turnInFlight) {
      const wait = await waitForBoundary(state, graceMs);
      if (wait.kind === 'failed') {
        return { outcome: 'failed', detail: errorDetail(wait.error ?? state.failure) };
      }
      if (wait.kind === 'closed') {
        return { outcome: 'failed', detail: 'run ended before model switch could complete' };
      }
      if (wait.kind === 'timeout') {
        try {
          if (typeof state.wire.interrupt !== 'function') {
            throw new Error('Codex wire does not support turn/interrupt');
          }
          state.wire.interrupt();
        } catch (error) {
          const failure = failRun(
            state,
            { stage: 'model-switch', category: 'unknown' },
            thrown(error),
          );
          return { outcome: 'failed', detail: errorDetail(failure) };
        }
        const settleGrace = Math.max(graceMs, DEFAULT_POST_INTERRUPT_GRACE_MS);
        const settled = await waitForBoundary(state, settleGrace);
        if (settled.kind === 'failed') {
          return { outcome: 'failed', detail: errorDetail(settled.error ?? state.failure) };
        }
        if (settled.kind === 'closed') {
          return { outcome: 'failed', detail: 'run ended before model switch could complete' };
        }
        if (settled.kind === 'timeout') {
          const failure = failRun(
            state,
            { stage: 'model-switch', category: 'unknown' },
            new Error('Codex turn did not settle after turn/interrupt'),
          );
          return { outcome: 'failed', detail: errorDetail(failure) };
        }
        hardStopped = true;
      }
    }

    if (state.closed || state.disposed || state.failure !== undefined) {
      return {
        outcome: 'failed',
        detail: state.failure !== undefined
          ? errorDetail(state.failure)
          : 'run ended before model switch could complete',
      };
    }

    state.model = model;
    state.turnModel = model;
    state.switchPending = false;
    try {
      // Task 11 verified `turn/start` accepts `model` on the SAME thread and
      // keeps it for subsequent turns: no new thread, no summary hand-off.
      await beginTurn(state, [CONTINUATION_PROMPT], model);
    } catch (error) {
      const failure = failRun(
        state,
        { stage: 'model-switch', category: 'unknown' },
        thrown(error),
      );
      return { outcome: 'failed', detail: errorDetail(failure) };
    }
    return hardStopped
      ? { outcome: 'hard-stopped', detail: HARD_STOP_DETAIL }
      : { outcome: 'switched' };
  } finally {
    state.switchPending = false;
  }
}

function createControl(runs) {
  return {
    listRuns() {
      const ids = [];
      for (const [runId, state] of runs) {
        if (!state.closed && !state.disposed) ids.push(runId);
      }
      return ids;
    },
    async requestModelSwitch(runId, selection, graceMs) {
      const state = runs.get(runId);
      if (state === undefined || state.closed || state.disposed) {
        return { outcome: 'failed', detail: 'run not found or no longer live' };
      }
      const model = typeof selection === 'string' ? selection : selection?.model;
      if (typeof model !== 'string' || model.length === 0) {
        return { outcome: 'failed', detail: 'selection.model must be a non-empty string' };
      }
      const grace = normalizeGrace(graceMs);
      if (grace === undefined) {
        return { outcome: 'failed', detail: 'graceMs must be a non-negative finite number' };
      }
      const previous = state.switchChain;
      const next = previous
        .catch(() => {})
        .then(() => performModelSwitch(state, model, grace));
      state.switchChain = next.catch(() => {});
      return next;
    },
  };
}

/* ------------------------------------------------------------------ *
 * Provider construction / bundle apply.
 * ------------------------------------------------------------------ */

function validateProviderOptions(options) {
  const providerName = options.providerName ?? DEFAULT_PROVIDER_NAME;
  if (typeof providerName !== 'string' || providerName.length === 0) {
    throw new Error(`${PREFIX}: providerName must be a non-empty string`);
  }
  const permissionMode = options.permissionMode ?? DEFAULT_CODEX_PERMISSION_MODE;
  if (!CODEX_PERMISSION_MODES.includes(permissionMode)) {
    throw new Error(
      `${PREFIX}: permissionMode must be one of ${CODEX_PERMISSION_MODES.join(', ')}`,
    );
  }
  const disposeGraceMs = options.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS;
  assertPositiveFinite(PREFIX, 'disposeGraceMs', disposeGraceMs);
  if (disposeGraceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`${PREFIX}: disposeGraceMs must be no greater than ${MAX_TIMER_DELAY_MS}`);
  }
  const model = options.model;
  if (model !== undefined && (typeof model !== 'string' || model.length === 0)) {
    throw new Error(`${PREFIX}: model must be a non-empty string when provided`);
  }
  const env = options.env ?? {};
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    throw new Error(`${PREFIX}: env must be a record of string values`);
  }
  return {
    providerName,
    permissionMode,
    disposeGraceMs,
    model,
    env,
  };
}

function validateWire(wire) {
  if (wire === null || typeof wire !== 'object') {
    throw new Error(`${PREFIX}: wire must be an object when provided`);
  }
  for (const method of ['start', 'initialize', 'startThread', 'startTurn', 'interrupt', 'close']) {
    if (typeof wire[method] !== 'function') {
      throw new Error(`${PREFIX}: injected wire must expose ${method}()`);
    }
  }
}

/**
 * Build one independent continuable Codex provider plus its control service.
 * Exported so tests can inject `wire` / `spawn` without credentials.
 */
export function makeProvider(options = {}) {
  const resolved = validateProviderOptions(options);
  const injectedWire = options.wire;
  const spawn = options.spawn;
  const onError = options.onError;
  if (injectedWire !== undefined) validateWire(injectedWire);
  if (spawn !== undefined && typeof spawn !== 'function') {
    throw new Error(`${PREFIX}: spawn must be a function when provided`);
  }

  const runs = new Map();
  const control = createControl(runs);

  function reportFailure(error, stopReason = 'error') {
    try {
      onError?.(error, stopReason);
    } catch {
      // Host diagnostic logging cannot replace the product failure.
    }
  }

  async function start(request) {
    const texts = textTask(request?.prompt);
    const requestSignal = request?.signal;
    if (requestSignal?.aborted) {
      throw new Error(`${PREFIX}: request was aborted before app-server startup`);
    }

    let cwd;
    try {
      cwd = assertUsableCwd(PREFIX, 'child cwd', request.cwd);
    } catch (error) {
      if (requestSignal?.aborted) {
        throw new Error(`${PREFIX}: request was aborted before app-server startup`);
      }
      const failure = new CodexRunFailure({ stage: 'initialize', category: 'unknown' }, error);
      reportFailure(failure);
      throw failure;
    }

    let child;
    let childFailure;
    let childProcessFailure;
    const providedWire = injectedWire;
    if (spawn !== undefined) {
      let argv;
      try {
        argv = injectedWire !== undefined
          ? ['codex', 'app-server', '--stdio']
          : codexAppServerArgv();
        child = spawn({
          argv,
          cwd,
          stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
          graceMs: resolved.disposeGraceMs,
          env: resolved.env,
        });
      } catch (error) {
        throw new CodexRunFailure({ stage: 'initialize', category: 'unknown' }, thrown(error));
      }
      childProcessFailure = child.done.then(
        (outcome) => {
          const failure = new CodexRunFailure({
            stage: 'process',
            category: 'process',
            outcome,
          });
          throw failure;
        },
        (error) => {
          childFailure = thrown(error);
          const failure = new CodexRunFailure({
            stage: 'process',
            category: 'unknown',
          }, childFailure);
          throw failure;
        },
      );
      void childProcessFailure.catch(() => {});
    } else if (injectedWire === undefined) {
      throw new CodexRunFailure(
        { stage: 'initialize', category: 'unknown' },
        new Error(`${PREFIX}: subprocess spawn seam is unavailable`),
      );
    }

    let wire;
    try {
      if (providedWire !== undefined) {
        wire = providedWire;
      } else {
        wire = new CodexAppServerWire(
          child.stdout,
          child.stdin,
          resolved.permissionMode,
          resolved.model,
        );
      }
    } catch (error) {
      if (child !== undefined) {
        try { await disposeCodexChild(undefined, child); } catch { /* startup failure remains authoritative */ }
      }
      throw new CodexRunFailure({ stage: 'initialize', category: 'unknown' }, thrown(error));
    }

    const onStderr = (chunk) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      try {
        process.stderr.write(bytes);
      } catch {
        // host stderr is an observation sink, not a run failure authority
      }
    };
    const onStderrError = () => {};
    child?.stderr?.on('data', onStderr);
    child?.stderr?.on('error', onStderrError);

    let processFailure;
    if (childProcessFailure !== undefined) {
      processFailure = childProcessFailure.catch(async (error) => {
        await new Promise((resolvePromise) => { setImmediate(resolvePromise); });
        throw error;
      });
      void processFailure.catch(() => {});
    }

    const runAbort = new AbortController();
    let state;
    const onAbort = () => {
      if (state !== undefined) {
        requestCancel(state);
        return;
      }
      if (!runAbort.signal.aborted) {
        runAbort.abort(new Error(`${PREFIX}: run cancelled locally`));
      }
      try {
        wire?.interrupt();
      } catch {
        // startup rollback owns teardown
      }
    };
    requestSignal?.addEventListener('abort', onAbort, { once: true });

    let startupStage = 'initialize';
    try {
      wire.start();
      if (processFailure !== undefined) {
        await Promise.race([wire.initialize(requestSignal), processFailure]);
        startupStage = 'thread-start';
        await Promise.race([wire.startThread(cwd, requestSignal), processFailure]);
      } else {
        await wire.initialize(requestSignal);
        startupStage = 'thread-start';
        await wire.startThread(cwd, requestSignal);
      }
      if (runAbort.signal.aborted || requestSignal?.aborted) {
        throw new Error(`${PREFIX}: request was aborted before app-server startup`);
      }
    } catch (error) {
      requestSignal?.removeEventListener('abort', onAbort);
      const cancelledBeforeCleanup = runAbort.signal.aborted || Boolean(requestSignal?.aborted);
      if (child !== undefined && !cancelledBeforeCleanup) {
        // let an already-exiting process publish its outcome before rollback
        await new Promise((resolvePromise) => { setImmediate(resolvePromise); });
      }
      const failure = error instanceof CodexRunFailure
        ? error
        : new CodexRunFailure({
          stage: startupStage,
          category: 'unknown',
        }, thrown(error));
      try {
        await disposeCodexChild(wire, child);
      } catch (disposeError) {
        const cleanupFailure = thrown(disposeError);
        const aggregate = new AggregateError(
          [failure, cleanupFailure],
          `${failure.message}; ${cleanupFailure.message}`,
        );
        reportFailure(aggregate);
        throw aggregate;
      } finally {
        child?.stderr?.off('data', onStderr);
        child?.stderr?.off('error', onStderrError);
      }
      if (cancelledBeforeCleanup) {
        throw new Error(`${PREFIX}: request was aborted before run publication`);
      }
      reportFailure(failure);
      throw failure;
    }

    const runId = randomUUID();
    const resultDeferred = deferred();
    state = {
      id: runId,
      wire,
      child,
      runAbort,
      resultDeferred,
      resultResolved: false,
      closed: false,
      disposed: false,
      failure: undefined,
      diagnostic: undefined,
      lastAnswer: undefined,
      model: resolved.model,
      turnModel: undefined,
      turnInFlight: false,
      turnHandle: undefined,
      switchPending: false,
      boundaryWaiters: new Set(),
      switchChain: Promise.resolve(),
      reportFailure,
    };
    runs.set(runId, state);
    const result = resultDeferred.promise;
    void result.then(
      () => {
        state.closed = true;
        runs.delete(runId);
      },
      () => {
        state.closed = true;
        runs.delete(runId);
      },
    );
    if (processFailure !== undefined) {
      processFailure.catch((error) => {
        if (state.disposed || state.resultResolved) return;
        if (error instanceof CodexRunFailure) {
          failRun(state, error);
        } else {
          failRun(state, { stage: 'process', category: 'process' }, thrown(error));
        }
      });
    }

    try {
      await beginTurn(state, texts, undefined);
    } catch (error) {
      failRun(state, { stage: 'turn-start', category: 'unknown' }, thrown(error));
    }

    return createRunHandle({
      id: runId,
      result,
      signal: requestSignal ?? new AbortController().signal,
      onAbort,
      requestCancel: () => { requestCancel(state); },
      teardown: async () => {
        if (state.disposePromise !== undefined) return state.disposePromise;
        state.disposed = true;
        state.closed = true;
        state.switchPending = false;
        runs.delete(runId);
        notifyBoundary(state, { kind: 'closed' });
        requestCancel(state);
        state.disposePromise = (async () => {
          try {
            await disposeCodexChild(state.wire, state.child);
          } catch (error) {
            const failure = thrown(error);
            reportFailure(failure);
            throw failure;
          } finally {
            child?.stderr?.off('data', onStderr);
            child?.stderr?.off('error', onStderrError);
          }
        })();
        return state.disposePromise;
      },
    });
  }

  return {
    name: resolved.providerName,
    capabilities: NO_START_CAPABILITIES,
    inheritsParentContext: false,
    start,
    control,
  };
}

const aggregateMembers = new WeakMap();

function createAggregateControl() {
  const members = new Set();
  const aggregate = {
    listRuns() {
      const runs = [];
      for (const member of members) {
        runs.push(...member.listRuns());
      }
      return runs;
    },
    async requestModelSwitch(runId, selection, graceMs) {
      for (const member of members) {
        if (member.listRuns().includes(runId)) {
          return member.requestModelSwitch(runId, selection, graceMs);
        }
      }
      return { outcome: 'failed', detail: 'run not found or no longer live' };
    },
  };
  aggregateMembers.set(aggregate, members);
  return aggregate;
}

function registerControlService(ctx, control) {
  const existing = typeof ctx.get === 'function'
    ? ctx.get('agentMonitorCodexControl')
    : undefined;
  let aggregate = existing;
  let members = existing === undefined ? undefined : aggregateMembers.get(existing);
  if (aggregate === undefined || members === undefined) {
    aggregate = createAggregateControl();
    members = aggregateMembers.get(aggregate);
    if (typeof ctx.provide === 'function') {
      ctx.provide('agentMonitorCodexControl', aggregate);
    } else if (typeof ctx.set === 'function') {
      ctx.set('agentMonitorCodexControl', aggregate);
    } else {
      throw new Error(`${PREFIX}: context cannot provide agentMonitorCodexControl`);
    }
  }
  members.add(control);
  if (typeof ctx.effect === 'function') {
    ctx.effect(
      () => () => { members.delete(control); },
      'agentMonitorCodexControl.member',
    );
  }
}

/**
 * Register one continuable Codex provider instance and the shared
 * agentMonitorCodexControl Cordis service.
 */
export function apply(ctx, config = {}) {
  const resolved = validateProviderOptions(config);
  const provider = makeProvider({
    providerName: resolved.providerName,
    model: resolved.model,
    env: resolved.env,
    permissionMode: resolved.permissionMode,
    disposeGraceMs: resolved.disposeGraceMs,
    spawn: (spec) => ctx.subprocess.spawn(spec),
    onError: (error, stopReason) => {
      ctx.logger?.warn?.(
        `${PREFIX} "${resolved.providerName}": child run failed (${stopReason}): %o`,
        error,
      );
    },
  });
  ctx.subagents.registerProvider(provider);
  registerControlService(ctx, provider.control);
}

export { CodexAppServerWire, disposeCodexChild };
