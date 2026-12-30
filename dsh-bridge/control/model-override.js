// setDefinitionDefaultModel (spec §9.3). An app-generated owner is rewritten in
// place; any other owner gets an override bundle whose patch is keyed by the
// target row id, so DSH applies it after the original and it is reversible.

import fs from 'node:fs';
import path from 'node:path';
import {
  fail,
  getPluginManager,
  isAppOwnedBundle,
  renderAgentOptionsYaml,
  resolveStateDir,
  resolvedPackageDirs,
  validateModel,
} from './definitions.js';

const TARGET_ID_RE = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
// Templates from definitions.js put agentOptions last, under the tool row (8-space config).
const AGENT_OPTIONS_BLOCK_RE = /^ {8}agentOptions:\n(?: {10}[^\n]*\n)*/m;
// Provider-tool rows carry the model name as a plain `model:` line on the provider row.
const PROVIDER_MODEL_LINE_RE = /^ {8}model: [^\n]*$/m;

function rewriteInPlace(patchPath, selection) {
  const text = fs
    .readFileSync(patchPath, 'utf8')
    .replace(AGENT_OPTIONS_BLOCK_RE, '')
    .replace(PROVIDER_MODEL_LINE_RE, `        model: ${selection.model}`);
  const base = text.endsWith('\n') ? text : `${text}\n`;
  // HMR recomposition of an in-place edit is unverified (spec §14 Q1); reported as pending.
  fs.writeFileSync(patchPath, `${base}${renderAgentOptionsYaml(selection, 8)}\n`, 'utf8');
  return { changed: true, application: 'pending-hmr', stage: 'rewrite', target: patchPath };
}

function writeOverride(stateDir, targetId, selection) {
  const dir = path.resolve(stateDir, 'generated-bundles', `override-${targetId}`);
  const pkg = {
    name: `@agent-monitor-generated/override-${targetId}`,
    version: '1.0.0',
    private: true,
    type: 'module',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    agentMonitor: { ownedKind: 'override', targetId },
  };
  const patch = `- id: ${targetId}\n  config:\n${renderAgentOptionsYaml(selection, 4)}\n`;

  // Overwrite on re-run so the same target never produces a second bundle dir.
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), patch, 'utf8');
  return dir;
}

export async function setDefinitionDefaultModel(ctx, params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw fail('INVALID_INPUT', 'params must be an object');
  }
  const { targetId, provider, model, reasoningEffort } = params;
  if (typeof targetId !== 'string' || !TARGET_ID_RE.test(targetId)) {
    throw fail('INVALID_INPUT', 'targetId is invalid');
  }
  const selection = { provider, model, reasoningEffort };
  validateModel(selection, 'model');

  const pluginManager = getPluginManager(ctx);
  if (typeof pluginManager.listPlugins !== 'function') {
    throw fail('PLUGIN_MANAGER_UNAVAILABLE', 'pluginManager.listPlugins is not available');
  }
  const rawPlugins = await pluginManager.listPlugins();
  const plugin = (Array.isArray(rawPlugins) ? rawPlugins : []).find(
    (item) => item && typeof item === 'object' && [item.patchId, item.id, item.entryId].includes(targetId),
  );
  if (!plugin) {
    throw fail('TARGET_NOT_FOUND', `No definition row with id: ${targetId}`);
  }

  let bundles = [];
  if (typeof pluginManager.listBundles === 'function') {
    try {
      const rawBundles = await pluginManager.listBundles();
      if (Array.isArray(rawBundles)) bundles = rawBundles;
    } catch {
      // ownership then comes from the plugin record alone
    }
  }
  const bundle = bundles.find((item) => item && item.name === plugin.bundleName) ?? null;
  const owners = [plugin, bundle].filter(Boolean);
  const ownedPatch = owners
    .flatMap((owner) => resolvedPackageDirs(owner))
    .map((dir) => path.join(dir, 'cordis.patch.yml'))
    .find((file) => fs.existsSync(file));

  if (ownedPatch && owners.some((owner) => isAppOwnedBundle(owner) === 'app-generated')) {
    return rewriteInPlace(ownedPatch, selection);
  }

  if (typeof pluginManager.installBundle !== 'function') {
    throw fail('PLUGIN_MANAGER_UNAVAILABLE', 'pluginManager.installBundle is not available');
  }
  const dir = writeOverride(resolveStateDir(), targetId, selection);
  return await pluginManager.installBundle(dir, { enabled: true });
}
