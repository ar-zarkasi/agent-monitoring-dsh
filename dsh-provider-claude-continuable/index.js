/**
 * Continuable Claude Code subagent provider over the official Agent SDK.
 *
 * Keeps one DSH SubagentRun open across multiple SDK turns by feeding the SDK
 * a streaming AsyncIterable prompt from an internal queue. Exposes a Cordis
 * service (`agentMonitorClaudeControl`) for graceful model switches between
 * turns, with a hard-interrupt fallback after a bounded grace period.
 *
 * The SDK and the shared subprocess spawn seam are injectable so tests never
 * need an Anthropic credential or a real CLI process.
 */

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export const name = 'dsh-provider-claude-continuable';
export const inject = ['subagents', 'subprocess'];

const PREFIX = 'dsh-provider-claude-continuable';

export const DEFAULT_PROVIDER_NAME = 'claude-continuable';
export const DEFAULT_DISPOSE_GRACE_MS = 3_000;
export const DEFAULT_MODEL_SWITCH_GRACE_MS = 5_000;
export const CONTINUATION_PROMPT = 'Continue the task from where you left off and finish it.'
export const HARD_STOP_DETAIL =
  'turn aborted before boundary; in-flight tool effects may be incomplete';

export const CLAUDE_CODE_PERMISSION_MODES = Object.freeze([
  'dontAsk',
  'acceptEdits',
  'auto',
  'plan',
  'bypassPermissions',
]);

export const DEFAULT_CLAUDE_CODE_PERMISSION_MODE = 'dontAsk';

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const SUPPORTED_UNATTENDED_DIALOG_KINDS = ['refusal_fallback_prompt'];
const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i;
const DSH_ENV_PREFIX = 'DSH_';

export const NO_START_CAPABILITIES = Object.freeze({
  agentOptions: false,
  agentPreset: false,
  depthLimit: false,
});

function thrown(value) {
  return value instanceof Error ? value : new Error(String(value));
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
    'product: Claude Code',
    `stage: ${facts.stage}`,
    `category: ${facts.category}`,
  ];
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

class ClaudeCodeFailure extends Error {
  constructor(facts, cause) {
    super(
      `${PREFIX}: ${failureDiagnostic(facts)}`,
      cause === undefined ? undefined : { cause },
    );
    this.name = 'ClaudeCodeFailure';
    this.facts = facts;
  }
}

function errorDetail(error) {
  if (error instanceof ClaudeCodeFailure && error.cause instanceof Error) {
    return `${error.message}: ${error.cause.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function sdkFailureCategory(subtype) {
  switch (subtype) {
    case 'error_max_turns':
    case 'error_max_budget_usd':
    case 'error_max_structured_output_retries':
      return 'limit';
    case 'error_during_execution':
      return 'product-error';
    default:
      return 'unknown';
  }
}

function unattendedDiagnostic(mode, request, decision, reason) {
  return `Claude Code unattended decision (mode: ${mode}; request: ${request}; decision: ${decision}): ${reason}`;
}

/**
 * Validate and preserve the initial task before crossing the SDK boundary.
 * Mirrors the shipped provider's text-only one-shot prompt rule.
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
  return texts.join('');
}

function successfulResult(message) {
  if (message.subtype !== 'success') {
    const category = sdkFailureCategory(message.subtype);
    const detail = category === 'unknown' ? undefined : (message.errors ?? []).join('; ');
    throw new ClaudeCodeFailure(
      { stage: 'query-run', category },
      detail === undefined || detail.length === 0 ? undefined : new Error(detail),
    );
  }
  if (message.is_error || typeof message.result !== 'string' || message.result.trim().length === 0) {
    throw new ClaudeCodeFailure({
      stage: 'query-run',
      category: 'invalid-result',
    });
  }
  return message.result;
}

function scrubbedParentEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined
      && !SENSITIVE_ENV_PATTERN.test(key)
      && !key.toUpperCase().startsWith(DSH_ENV_PREFIX)
    ) {
      env[key] = value;
    }
  }
  return env;
}

function sdkEnvironmentOverlay(env) {
  const source = env ?? {};
  const overlay = { ...source };
  for (const envName of Object.keys(scrubbedParentEnv())) {
    if (!(envName in source)) overlay[envName] = undefined;
  }
  return overlay;
}

function claudeSpawnSpec(options, graceMs) {
  if (options.cwd === undefined || options.cwd.length === 0) {
    throw new Error(`${PREFIX}: SDK spawn request omitted its workspace`);
  }
  return {
    argv: [options.command, ...options.args],
    cwd: options.cwd,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
    graceMs,
    signal: options.signal,
    env: sdkEnvironmentOverlay(options.env),
  };
}

/** SDK-facing view of one shared managed process (copied from the shipped wrapper). */
class ManagedClaudeCodeProcess {
  constructor(child) {
    this.child = child;
    this.events = new EventEmitter();
    this.outcomeValue = undefined;
    this.killRequested = false;
    this.stdin = child.stdin;
    this.stdout = child.stdout;
    this.events.on('error', () => {});
    void child.done.then(
      (outcome) => {
        this.outcomeValue = outcome;
        this.events.emit('exit', outcome.exitCode, outcome.signal);
      },
      (error) => {
        this.events.emit('error', thrown(error));
      },
    );
  }

  get killed() {
    return this.killRequested;
  }

  get exitCode() {
    return this.outcomeValue?.exitCode ?? null;
  }

  get signalCode() {
    return this.outcomeValue?.signal ?? null;
  }

  get outcome() {
    return this.outcomeValue;
  }

  kill(_signal) {
    if (this.killRequested || this.outcomeValue !== undefined) {
      return false;
    }
    this.killRequested = true;
    this.child.terminate();
    return true;
  }

  on(event, listener) {
    this.events.on(event, listener);
  }

  once(event, listener) {
    this.events.once(event, listener);
  }

  off(event, listener) {
    this.events.off(event, listener);
  }
}

function claudeQueryOptions(spec, controller, capture, captureDiagnostic) {
  const options = {
    abortController: controller,
    cwd: spec.cwd,
    ...(spec.model === undefined ? {} : { model: spec.model }),
    env: { ...scrubbedParentEnv(), ...spec.env },
    persistSession: false,
    disallowedTools: spec.permissionMode === 'plan'
      ? ['AskUserQuestion', 'ExitPlanMode']
      : ['AskUserQuestion'],
    permissionMode: spec.permissionMode,
    ...(spec.permissionMode === 'bypassPermissions'
      ? { allowDangerouslySkipPermissions: true }
      : {
        canUseTool: () => {
          captureDiagnostic(unattendedDiagnostic(
            spec.permissionMode,
            'tool permission',
            'denied',
            'the provider does not request human approval',
          ));
          return Promise.resolve({
            behavior: 'deny',
            message: 'This unattended Claude Code subagent cannot request human approval.',
          });
        },
      }),
    onElicitation: () => {
      captureDiagnostic(unattendedDiagnostic(
        spec.permissionMode,
        'MCP elicitation',
        'declined',
        'the provider does not collect interactive MCP input',
      ));
      return Promise.resolve({ action: 'decline' });
    },
    onUserDialog: () => {
      captureDiagnostic(unattendedDiagnostic(
        spec.permissionMode,
        'user dialog',
        'cancelled',
        'the provider does not render blocking dialogs',
      ));
      return Promise.resolve({ behavior: 'cancelled' });
    },
    supportedDialogKinds: SUPPORTED_UNATTENDED_DIALOG_KINDS,
  };

  if (spec.spawn !== undefined) {
    options.spawnClaudeCodeProcess = (spawnOptions) => {
      const child = spec.spawn(claudeSpawnSpec(spawnOptions, spec.disposeGraceMs));
      const process = new ManagedClaudeCodeProcess(child);
      capture(child, process);
      return process;
    };
  }

  return options;
}

/** Close the SDK query, terminate the managed range, and await quiescence. */
async function disposeClaudeCodeChild(query, child) {
  const failures = [];
  let outcome;
  if (child !== undefined) {
    void child.done.then(
      (value) => { outcome = value; },
      () => {},
    );
  }
  try {
    query?.close();
  } catch (error) {
    failures.push(thrown(error));
  }

  if (child !== undefined) {
    child.terminate();
    try {
      await child.waitForExit();
    } catch (error) {
      failures.push(thrown(error));
    }
  }

  const firstFailure = failures[0];
  if (firstFailure !== undefined) {
    const facts = {
      stage: 'teardown',
      category: 'unknown',
      outcome,
    };
    const cause = failures.length === 1
      ? firstFailure
      : new AggregateError(failures, 'Claude Code teardown failures');
    throw new ClaudeCodeFailure(facts, cause);
  }
  if (child !== undefined) {
    await child.done.catch(() => {});
  }
}

/**
 * Publish a seam-compliant SubagentRun handle (same idempotent disposal
 * semantics as dsh-subagent's subprocessRunHandle).
 */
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

/**
 * Input channel for the SDK streaming-input prompt. The provider owns writes;
 * closing it ends the SDK input stream.
 */
function createInputStream() {
  const queue = [];
  let closed = false;
  let wake;
  const wakeUp = () => {
    if (wake !== undefined) {
      const resolve = wake;
      wake = undefined;
      resolve();
    }
  };
  return {
    push(message) {
      if (closed) throw new Error(`${PREFIX}: input stream already closed`);
      queue.push(message);
      wakeUp();
    },
    close() {
      if (closed) return;
      closed = true;
      wakeUp();
    },
    stream: (async function* () {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift();
          continue;
        }
        if (closed) return;
        await new Promise((resolve) => { wake = resolve; });
      }
    })(),
  };
}

function userMessage(text) {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
    },
    parent_tool_use_id: null,
  };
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
    return Promise.resolve({ kind: 'boundary' });
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (event) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      state.boundaryWaiters.delete(finish);
      resolve(event);
    };
    timer = setTimeout(() => finish({ kind: 'timeout' }), graceMs);
    state.boundaryWaiters.add(finish);
  });
}

function failRun(state, facts, cause) {
  if (state.failure !== undefined) return state.failure;
  const failure = new ClaudeCodeFailure(facts, cause);
  state.failure = failure;
  const text = failureDiagnostic(facts);
  state.diagnostic = state.diagnostic === undefined ? text : `${text}\n${state.diagnostic}`;
  state.closed = true;
  try {
    state.input.close();
  } catch {
    // input may already be closed
  }
  try {
    state.query.close?.();
  } catch {
    // the original failure remains authoritative
  }
  notifyBoundary(state, { kind: 'failed', error: failure });
  if (typeof state.rejectFailure === 'function') {
    state.rejectFailure(failure);
  }
  return failure;
}

async function performModelSwitch(state, model, graceMs) {
  if (state.closed || state.disposed) {
    return { outcome: 'failed', detail: 'run not found or no longer live' };
  }
  if (state.failure !== undefined) {
    return { outcome: 'failed', detail: errorDetail(state.failure) };
  }
  state.switchPending = true;
  const applyAndContinue = async () => {
    if (typeof state.query.setModel !== 'function') {
      throw new Error('SDK Query does not support setModel()');
    }
    await state.query.setModel(model);
    state.model = model;
    state.turnInFlight = true;
    state.input.push(userMessage(CONTINUATION_PROMPT));
    state.switchPending = false;
  };
  try {
    const wait = state.turnInFlight
      ? await waitForBoundary(state, graceMs)
      : { kind: 'boundary' };

    if (wait.kind === 'failed') {
      return { outcome: 'failed', detail: errorDetail(wait.error ?? state.failure) };
    }
    if (wait.kind === 'closed') {
      return { outcome: 'failed', detail: 'run ended before model switch could complete' };
    }

    if (wait.kind === 'timeout') {
      state.ignoreInterruptedResult = true;
      try {
        if (typeof state.query.interrupt !== 'function') {
          throw new Error('SDK Query does not support interrupt()');
        }
        await state.query.interrupt();
      } catch (error) {
        state.ignoreInterruptedResult = false;
        const failure = failRun(state, { stage: 'model-switch', category: 'unknown' }, thrown(error));
        return { outcome: 'failed', detail: errorDetail(failure) };
      }
      state.turnInFlight = false;
      try {
        await applyAndContinue();
      } catch (error) {
        const failure = failRun(state, { stage: 'model-switch', category: 'unknown' }, thrown(error));
        return { outcome: 'failed', detail: errorDetail(failure) };
      }
      return { outcome: 'hard-stopped', detail: HARD_STOP_DETAIL };
    }

    if (state.closed || state.disposed) {
      return { outcome: 'failed', detail: 'run ended before model switch could complete' };
    }
    try {
      await applyAndContinue();
    } catch (error) {
      const failure = failRun(state, { stage: 'model-switch', category: 'unknown' }, thrown(error));
      return { outcome: 'failed', detail: errorDetail(failure) };
    }
    return { outcome: 'switched' };
  } finally {
    state.switchPending = false;
  }
}

function normalizeGrace(graceMs) {
  if (graceMs === undefined) return DEFAULT_MODEL_SWITCH_GRACE_MS;
  if (typeof graceMs !== 'number' || !Number.isFinite(graceMs) || graceMs < 0) return undefined;
  if (graceMs > MAX_TIMER_DELAY_MS) return undefined;
  return graceMs;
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

function normalizeSdk(sdk) {
  if (typeof sdk === 'function') return { query: sdk };
  if (sdk !== null && typeof sdk === 'object' && typeof sdk.query === 'function') {
    return sdk;
  }
  throw new Error(`${PREFIX}: SDK must expose query()`);
}

async function loadOfficialSdk() {
  const mod = await import('@anthropic-ai/claude-agent-sdk');
  return normalizeSdk(mod);
}

function validateProviderOptions(options) {
  const providerName = options.providerName ?? DEFAULT_PROVIDER_NAME;
  if (typeof providerName !== 'string' || providerName.length === 0) {
    throw new Error(`${PREFIX}: providerName must be a non-empty string`);
  }
  const permissionMode = options.permissionMode ?? DEFAULT_CLAUDE_CODE_PERMISSION_MODE;
  if (!CLAUDE_CODE_PERMISSION_MODES.includes(permissionMode)) {
    throw new Error(
      `${PREFIX}: permissionMode must be one of ${CLAUDE_CODE_PERMISSION_MODES.join(', ')}`,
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

/**
 * Build one independent continuable Claude Code provider plus its control
 * service. Exported so tests can inject `sdk` / `spawn` without credentials.
 */
export function makeProvider(options = {}) {
  const resolved = validateProviderOptions(options);
  const injectedSdk = options.sdk;
  const spawn = options.spawn;
  const onError = options.onError;
  if (injectedSdk !== undefined) normalizeSdk(injectedSdk);
  if (spawn !== undefined && typeof spawn !== 'function') {
    throw new Error(`${PREFIX}: spawn must be a function when provided`);
  }

  let sdkPromise;
  async function resolveSdk() {
    if (injectedSdk !== undefined) return normalizeSdk(injectedSdk);
    if (sdkPromise === undefined) {
      sdkPromise = loadOfficialSdk().catch((error) => {
        sdkPromise = undefined;
        throw error;
      });
    }
    return sdkPromise;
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
    const promptText = textTask(request?.prompt);
    if (request.signal?.aborted) {
      throw new Error(`${PREFIX}: request was aborted before SDK startup`);
    }

    let cwd;
    try {
      cwd = assertUsableCwd(PREFIX, 'child cwd', request.cwd);
    } catch (error) {
      if (request.signal?.aborted) {
        throw new Error(`${PREFIX}: request was aborted before SDK startup`);
      }
      const failure = new ClaudeCodeFailure({ stage: 'query-start', category: 'unknown' }, error);
      reportFailure(failure);
      throw failure;
    }

    const sdk = await resolveSdk();
    if (request.signal?.aborted) {
      throw new Error(`${PREFIX}: request was aborted before SDK startup`);
    }

    const input = createInputStream();
    input.push(userMessage(promptText));

    const controller = new AbortController();
    let state;

    const requestCancel = () => {
      if (!controller.signal.aborted) {
        controller.abort(new Error(`${PREFIX}: run cancelled locally`));
      }
      try {
        input.close();
      } catch {
        // input may already be closed
      }
      if (state !== undefined && !state.closed) {
        state.closed = true;
        notifyBoundary(state, { kind: 'closed' });
      }
    };
    const onAbort = () => { requestCancel(); };
    request.signal.addEventListener('abort', onAbort, { once: true });

    let child;
    let childFailure;
    let childProcessFailure;
    let query;
    let managedProcess;
    let diagnostic;
    const captureDiagnostic = (value) => { diagnostic = value; };
    const prependFailureDiagnostic = (facts) => {
      const failure = failureDiagnostic(facts);
      diagnostic = diagnostic === undefined ? failure : `${failure}\n${diagnostic}`;
    };
    const captureChild = (captured, process) => {
      child = captured;
      managedProcess = process;
      childProcessFailure = captured.done.then(
        () => new Promise(() => {}),
        (error) => {
          childFailure = thrown(error);
          throw childFailure;
        },
      );
      void childProcessFailure.catch(() => {});
    };

    try {
      query = await sdk.query({
        prompt: input.stream,
        options: claudeQueryOptions(
          {
            cwd,
            model: resolved.model,
            permissionMode: resolved.permissionMode,
            env: resolved.env,
            disposeGraceMs: resolved.disposeGraceMs,
            spawn,
          },
          controller,
          captureChild,
          captureDiagnostic,
        ),
      });
      if (spawn !== undefined && (child === undefined || childProcessFailure === undefined)) {
        throw new Error(
          `${PREFIX}: official SDK did not publish a controllable Claude Code process`,
        );
      }
      if (controller.signal.aborted) {
        throw new Error(`${PREFIX}: request was aborted before SDK startup`);
      }
    } catch (error) {
      request.signal.removeEventListener('abort', onAbort);
      const cancelledBeforeCleanup = controller.signal.aborted;
      await Promise.resolve();
      const startupOutcome = managedProcess?.outcome;
      const startupFacts = {
        stage: 'query-start',
        category: 'unknown',
        outcome: startupOutcome,
      };
      const startupFailure = (cause = childFailure ?? error) => new ClaudeCodeFailure(
        startupFacts,
        thrown(cause),
      );
      requestCancel();
      if (child !== undefined) {
        try {
          await disposeClaudeCodeChild(query, child);
        } catch (disposeError) {
          const failure = startupFailure();
          const cleanupFailure = thrown(disposeError);
          const aggregate = new AggregateError(
            [failure, cleanupFailure],
            `${failure.message}; ${cleanupFailure.message}`,
          );
          reportFailure(aggregate);
          throw aggregate;
        }
        if (cancelledBeforeCleanup || request.signal.aborted) {
          throw new Error(`${PREFIX}: request was aborted before SDK startup`);
        }
        const failure = startupFailure();
        reportFailure(failure);
        throw failure;
      } else if (query !== undefined) {
        try {
          query.close();
        } catch (disposeError) {
          const failure = startupFailure();
          const cleanupFailure = new ClaudeCodeFailure(
            { stage: 'teardown', category: 'unknown' },
            thrown(disposeError),
          );
          const aggregate = new AggregateError(
            [failure, cleanupFailure],
            `${failure.message}; ${cleanupFailure.message}`,
          );
          reportFailure(aggregate);
          throw aggregate;
        }
      }
      if (cancelledBeforeCleanup || request.signal.aborted) {
        throw new Error(`${PREFIX}: request was aborted before SDK startup`);
      }
      const failure = startupFailure();
      reportFailure(failure);
      throw failure;
    }

    const publishedQuery = query;
    const publishedChild = child;
    const publishedProcessFailure = childProcessFailure;
    const runId = randomUUID();

    state = {
      id: runId,
      query: publishedQuery,
      child: publishedChild,
      input,
      controller,
      diagnostic,
      lastAnswer: undefined,
      failure: undefined,
      closed: false,
      disposed: false,
      turnInFlight: true,
      switchPending: false,
      ignoreInterruptedResult: false,
      boundaryWaiters: new Set(),
      switchChain: Promise.resolve(),
      model: resolved.model,
      rejectFailure: undefined,
    };
    state.failurePromise = new Promise((_, reject) => { state.rejectFailure = reject; });
    void state.failurePromise.catch(() => {});
    runs.set(runId, state);

    const attempt = async () => {
      let receivedResult = false;
      let lastAnswer;
      try {
        for await (const message of publishedQuery) {
          if (message?.type === 'system' && message.subtype === 'permission_denied') {
            captureDiagnostic(unattendedDiagnostic(
              resolved.permissionMode,
              'tool permission',
              'denied',
              'Claude Code denied the request before an interactive prompt',
            ));
            continue;
          }
          if (message?.type !== 'result') continue;
          receivedResult = true;
          if (message.is_error && (state.switchPending || state.ignoreInterruptedResult)) {
            if (state.ignoreInterruptedResult) state.ignoreInterruptedResult = false;
            continue;
          }
          const answer = successfulResult(message);
          lastAnswer = answer;
          state.lastAnswer = answer;
          state.turnInFlight = false;
          const switching = state.switchPending;
          notifyBoundary(state, { kind: 'boundary' });
          if (!switching) {
            input.close();
            break;
          }
        }
        if (state.failure !== undefined) throw state.failure;
        if (lastAnswer === undefined || state.turnInFlight) {
          throw new ClaudeCodeFailure({
            stage: 'query-run',
            category: 'invalid-result',
          });
        }
        return {
          output: [{ type: 'text', text: lastAnswer }],
          stopReason: 'completed',
        };
      } catch (error) {
        if (state.failure !== undefined) {
          throw state.failure;
        }
        const processOutcome = managedProcess?.outcome;
        let facts;
        if (error instanceof ClaudeCodeFailure) {
          facts = { ...error.facts, outcome: processOutcome };
        } else if (processOutcome !== undefined && !receivedResult) {
          facts = {
            stage: 'process',
            category: 'process',
            outcome: processOutcome,
          };
        } else {
          facts = {
            stage: 'query-run',
            category: 'unknown',
            outcome: processOutcome,
          };
        }
        prependFailureDiagnostic(facts);
        state.diagnostic = diagnostic;
        throw error instanceof ClaudeCodeFailure
          ? error
          : new ClaudeCodeFailure(facts, thrown(error));
      } finally {
        try {
          input.close();
        } catch {
          // already closed
        }
        state.closed = true;
        notifyBoundary(state, { kind: 'closed' });
      }
    };

    const result = settleRunResult({
      attempt,
      collectOutput: () => (
        state.lastAnswer === undefined
          ? []
          : [{ type: 'text', text: state.lastAnswer }]
      ),
      collectDiagnostic: () => state.diagnostic,
      cancelled: () => controller.signal.aborted,
      onError: (error, stopReason) => { reportFailure(error, stopReason); },
      signal: request.signal,
      onAbort,
    });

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

    return createRunHandle({
      id: runId,
      result,
      signal: request.signal,
      onAbort,
      requestCancel,
      teardown: async () => {
        state.disposed = true;
        state.closed = true;
        runs.delete(runId);
        notifyBoundary(state, { kind: 'closed' });
        try {
          await disposeClaudeCodeChild(publishedQuery, publishedChild);
        } catch (error) {
          const failure = thrown(error);
          reportFailure(failure);
          throw failure;
        }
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

function settleRunResult(parts) {
  return (async () => {
    try {
      const result = await parts.attempt();
      return parts.cancelled()
        ? { output: parts.collectOutput(), stopReason: 'aborted' }
        : result;
    } catch (error) {
      if (parts.cancelled()) {
        return { output: parts.collectOutput(), stopReason: 'aborted' };
      }
      try {
        parts.onError?.(thrown(error), 'error');
      } catch {
        // diagnostic sink cannot reject the run result
      }
      const collected = parts.collectDiagnostic?.();
      const diagnostic = collected === undefined
        ? undefined
        : limitDiagnostic(collected);
      return {
        output: parts.collectOutput(),
        ...(diagnostic === undefined ? {} : { diagnostic }),
        stopReason: 'error',
      };
    } finally {
      parts.signal.removeEventListener('abort', parts.onAbort);
    }
  })();
}

const MAX_DIAGNOSTIC_BYTES = 4_096;
const DIAGNOSTIC_SUFFIX = '\n[diagnostic truncated]';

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
    ? ctx.get('agentMonitorClaudeControl')
    : undefined;
  let aggregate = existing;
  let members = existing === undefined ? undefined : aggregateMembers.get(existing);
  if (aggregate === undefined || members === undefined) {
    aggregate = createAggregateControl();
    members = aggregateMembers.get(aggregate);
    if (typeof ctx.provide === 'function') {
      ctx.provide('agentMonitorClaudeControl', aggregate);
    } else if (typeof ctx.set === 'function') {
      ctx.set('agentMonitorClaudeControl', aggregate);
    } else {
      throw new Error(`${PREFIX}: context cannot provide agentMonitorClaudeControl`);
    }
  }
  members.add(control);
  if (typeof ctx.effect === 'function') {
    ctx.effect(
      () => () => { members.delete(control); },
      'agentMonitorClaudeControl.member',
    );
  }
}

/**
 * Register one continuable Claude Code provider instance and the shared
 * agentMonitorClaudeControl Cordis service.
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
