// Control-plane handlers for a DSH-native child's model choice and interruption.
// See references/spec.md §12.2 and constraint C3.

const SELECT_TIMEOUT_MS = 10_000;

const SUBAGENT_ERROR_CODES = new Set([
  'CONTINUATION_UNAVAILABLE',
  'PERSISTENCE_UNCONFIRMED',
  'NOT_RESUMABLE',
  'UNAUTHORIZED',
  'MODEL_ROUTE_NOT_ALLOWED',
  'MODEL_UNAVAILABLE',
  'LLM_PROVIDER_NOT_FOUND',
]);

function controlError(code, message) {
  const err = new Error(message);
  err.code = code;
  err.expose = true;
  return err;
}

function resolveSubagents(ctx) {
  const fromContext = typeof ctx?.get === 'function' ? ctx.get('subagents') : undefined;
  return fromContext ?? ctx?.subagents;
}

function subagentError(err) {
  if (err && typeof err.code === 'string' && SUBAGENT_ERROR_CODES.has(err.code)) {
    return controlError(err.code, typeof err.message === 'string' ? err.message : String(err));
  }
  return controlError('UNKNOWN', String(err));
}

export async function selectChildModel(ctx, params) {
  const subagents = resolveSubagents(ctx);
  if (!subagents || typeof subagents.selectModel !== 'function') {
    throw controlError('CONTROL_UNAVAILABLE', 'Subagent control is unavailable');
  }

  const { childSessionId, provider, model, reasoningEffort } = params ?? {};
  const selection = { provider, model };
  if (reasoningEffort) selection.reasoningEffort = reasoningEffort;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SELECT_TIMEOUT_MS);
  try {
    const selected = await subagents.selectModel(
      childSessionId,
      selection,
      { kind: 'user' },
      controller.signal,
    );
    return { selected };
  } catch (err) {
    throw subagentError(err);
  } finally {
    clearTimeout(timer);
  }
}

export function interruptChild(ctx, params) {
  const subagents = resolveSubagents(ctx);
  if (!subagents || typeof subagents.interrupt !== 'function') {
    throw controlError('CONTROL_UNAVAILABLE', 'Subagent control is unavailable');
  }

  const { childSessionId } = params ?? {};
  try {
    subagents.interrupt(childSessionId, { kind: 'user' });
  } catch (err) {
    throw subagentError(err);
  }
  return { accepted: true };
}
