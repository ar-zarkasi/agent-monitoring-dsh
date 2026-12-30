// Closed action table for the local control channel. Add new control-plane
// actions here; socket-server.js is the only caller of dispatchAction().

import { computeLaneIdFromToolName } from '../index.js';
import { interruptChild, selectChildModel } from './child-model.js';
import {
  addDefinition,
  isAppOwnedBundle,
  removeDefinition,
  setDefinitionEnabled,
} from './definitions.js';
import { externalModelSwitch, listExternalContinuable } from './external-model.js';
import { setDefinitionDefaultModel } from './model-override.js';

function detectOwned(plugin, bundle) {
  for (const candidate of [plugin, bundle]) {
    const owned = isAppOwnedBundle(candidate);
    if (owned !== 'foreign') return owned;
  }
  return 'foreign';
}

function findPlugin(plugins, toolName, candidates) {
  const exact = plugins.find(
    (plugin) =>
      plugin &&
      typeof plugin === 'object' &&
      (plugin.toolName === toolName || plugin.config?.toolName === toolName),
  );
  if (exact) return exact;

  return (
    plugins.find((plugin) => {
      if (!plugin || typeof plugin !== 'object') return false;
      for (const key of ['id', 'entryId', 'patchId', 'rowId']) {
        const value = plugin[key];
        if (typeof value === 'string' && candidates.has(value)) return true;
      }
      return false;
    }) ?? null
  );
}

function findBundle(bundles, plugin, candidates) {
  if (plugin && typeof plugin.bundleName === 'string' && plugin.bundleName.length > 0) {
    const byName = bundles.find((bundle) => bundle?.name === plugin.bundleName);
    if (byName) return byName;
  }

  return (
    bundles.find((bundle) => {
      if (!bundle || !Array.isArray(bundle.rows)) return false;
      return bundle.rows.some((row) => {
        if (!row || typeof row !== 'object') return false;
        if (plugin?.entryId && row.entryId === plugin.entryId) return true;
        if (plugin?.patchId && row.rowId === plugin.patchId) return true;
        if (plugin?.id && row.rowId === plugin.id) return true;
        return typeof row.rowId === 'string' && candidates.has(row.rowId);
      });
    }) ?? null
  );
}

function buildDefinitionRow(toolName, laneId, plugins, bundles) {
  const candidates = new Set([toolName]);
  if (laneId) candidates.add(`tool-subagent-${laneId}`);

  const plugin = findPlugin(plugins, toolName, candidates);
  const bundle = findBundle(bundles, plugin, candidates);

  let id = toolName;
  if (plugin) {
    id = plugin.patchId ?? plugin.id ?? plugin.entryId ?? toolName;
  } else if (bundle && laneId) {
    id = `tool-subagent-${laneId}`;
  }

  const bundleName =
    (typeof plugin?.bundleName === 'string' && plugin.bundleName.length > 0
      ? plugin.bundleName
      : bundle?.name) ?? null;
  const owned = detectOwned(plugin, bundle);
  const enabled =
    typeof plugin?.enabled === 'boolean'
      ? plugin.enabled
      : typeof bundle?.enabled === 'boolean'
        ? bundle.enabled
        : true;

  return {
    id,
    entryId: typeof plugin?.entryId === 'string' ? plugin.entryId : null,
    kind: 'other',
    toolName,
    laneId,
    providerName: null,
    presetId: null,
    model: null,
    bundleName,
    owned,
    enabled,
    removable: owned === 'app-generated',
  };
}

async function handlePing() {
  return {
    dshVersion: process.env.DSH_CLIENT_VERSION ?? null,
    pid: process.pid,
  };
}

async function handleListDefinitions(ctx) {
  const rawTools = ctx.tools?.getAll?.() ?? [];
  const tools = Array.isArray(rawTools) ? rawTools : [];
  const pluginManager = ctx.get?.('pluginManager');

  let plugins = [];
  let bundles = [];
  if (pluginManager) {
    const safeCall = async (fn) => {
      try {
        return typeof fn === 'function' ? await fn() : undefined;
      } catch {
        return undefined;
      }
    };
    const [rawPlugins, rawBundles] = await Promise.all([
      safeCall(pluginManager.listPlugins?.bind(pluginManager)),
      safeCall(pluginManager.listBundles?.bind(pluginManager)),
    ]);
    if (Array.isArray(rawPlugins)) plugins = rawPlugins;
    if (Array.isArray(rawBundles)) bundles = rawBundles;
  }

  const rows = [];
  const seen = new Set();
  for (const tool of tools) {
    const toolName = tool?.name;
    const laneId = computeLaneIdFromToolName(toolName);
    if (!laneId || seen.has(toolName)) continue;
    seen.add(toolName);
    rows.push(buildDefinitionRow(toolName, laneId, plugins, bundles));
  }
  return rows;
}

const handlers = new Map([
  ['ping', handlePing],
  ['listDefinitions', handleListDefinitions],
  ['selectChildModel', selectChildModel],
  ['interruptChild', interruptChild],
  ['addDefinition', addDefinition],
  ['removeDefinition', removeDefinition],
  ['setDefinitionEnabled', setDefinitionEnabled],
  ['setDefinitionDefaultModel', setDefinitionDefaultModel],
  ['listExternalContinuable', listExternalContinuable],
  ['externalModelSwitch', externalModelSwitch],
]);

// Audit log records only names from this closed table, so unauthenticated callers
// cannot write arbitrary strings into control-audit.log.
export function isKnownAction(name) {
  return typeof name === 'string' && handlers.has(name);
}

export async function dispatchAction(ctx, name, params) {
  const handler = typeof name === 'string' ? handlers.get(name) : undefined;
  if (!handler) {
    return {
      ok: false,
      error: { code: 'UNKNOWN_ACTION', message: `Unknown action: ${String(name)}` },
    };
  }

  try {
    const result = await handler(ctx, params);
    return { ok: true, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code =
      err && typeof err === 'object' && typeof err.code === 'string' && err.code.length > 0
        ? err.code
        : 'INTERNAL';
    return { ok: false, error: { code, message } };
  }
}
