// setDefinitionDefaultModel (spec §9.3). Always install an override bundle whose
// patch is keyed by the target row id: the Task 11 spike verified that DSH does
// not recompose a bundle whose patch was edited on disk outside pluginManager.

import fs from 'node:fs';
import path from 'node:path';
import {
  fail,
  getPluginManager,
  renderAgentOptionsYaml,
  resolveStateDir,
  validateModel,
} from './definitions.js';

const TARGET_ID_RE = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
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

  if (typeof pluginManager.installBundle !== 'function') {
    throw fail('PLUGIN_MANAGER_UNAVAILABLE', 'pluginManager.installBundle is not available');
  }
  const dir = writeOverride(resolveStateDir(), targetId, selection);
  return await pluginManager.installBundle(dir, { enabled: true });
}
