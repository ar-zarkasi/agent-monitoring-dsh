// Control-plane handlers for live runs on the continuable external providers.
// See references/spec.md §10.4 and §8.2.

const CONTINUABLE_CONTROL_SERVICES = [
  'agentMonitorClaudeControl',
  'agentMonitorCodexControl',
];

function controlError(code, message) {
  const err = new Error(message);
  err.code = code;
  err.expose = true;
  return err;
}

function resolveControlServices(ctx) {
  const services = [];
  if (typeof ctx?.get !== 'function') return services;
  for (const name of CONTINUABLE_CONTROL_SERVICES) {
    const service = ctx.get(name);
    if (service && typeof service.listRuns === 'function') {
      services.push(service);
    }
  }
  return services;
}

function listRunsOf(service) {
  const runs = service.listRuns();
  return Array.isArray(runs) ? runs : [];
}

export async function externalModelSwitch(ctx, params) {
  const { runId, provider, model, graceMs } = params ?? {};
  const owner = resolveControlServices(ctx).find((service) =>
    listRunsOf(service).includes(runId),
  );
  if (!owner) {
    throw controlError('RUN_NOT_FOUND', `No live external run with id: ${String(runId)}`);
  }
  if (typeof owner.requestModelSwitch !== 'function') {
    throw controlError('CONTROL_UNAVAILABLE', 'External run control is unavailable');
  }
  return owner.requestModelSwitch(runId, { provider, model }, graceMs);
}

export function listExternalContinuable(ctx) {
  const runs = [];
  for (const service of resolveControlServices(ctx)) {
    runs.push(...listRunsOf(service));
  }
  return runs;
}
