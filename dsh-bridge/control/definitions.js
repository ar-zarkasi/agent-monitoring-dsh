// Generated subagent definition bundles and their control actions.
// Spec §9.1/§9.2/§11: validate every structured field before any file write or
// pluginManager call, and read ownership only from the bundle's own
// package.json `agentMonitor` marker — never from its name.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SLUG_RE = /^[a-z][a-z0-9-]{0,31}$/;
const TOOL_NAME_RE = /^subagent_[a-z0-9_]+$/;
const PRESET_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PERMISSION_MODE_RE = /^[A-Za-z0-9_-]+$/;
const MODEL_FIELD_RE = /^[A-Za-z0-9][A-Za-z0-9._:/_-]*$/;
const EFFORT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function resolveStateDir() {
  const override = process.env.DSH_AGENT_MONITOR_STATE_DIR;
  if (typeof override === 'string' && override.length > 0) return override;
  return path.join(os.homedir(), '.dsh', 'agent-monitor');
}

function validateSlug(slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || slug === 'lead') {
    throw fail(
      'INVALID_SLUG',
      'slug must match /^[a-z][a-z0-9-]{0,31}$/ and must not be "lead"',
    );
  }
}

export function validateModel(model, label) {
  if (model === undefined) return;
  if (!model || typeof model !== 'object' || Array.isArray(model)) {
    throw fail('INVALID_INPUT', `${label} must be an object`);
  }
  if (typeof model.provider !== 'string' || !MODEL_FIELD_RE.test(model.provider)) {
    throw fail('INVALID_INPUT', `${label}.provider is invalid`);
  }
  if (typeof model.model !== 'string' || !MODEL_FIELD_RE.test(model.model)) {
    throw fail('INVALID_INPUT', `${label}.model is invalid`);
  }
  if (
    model.reasoningEffort !== undefined &&
    (typeof model.reasoningEffort !== 'string' ||
      !EFFORT_RE.test(model.reasoningEffort))
  ) {
    throw fail('INVALID_INPUT', `${label}.reasoningEffort is invalid`);
  }
}

function validateAddInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw fail('INVALID_INPUT', 'input must be an object');
  }
  if (input.kind !== 'provider-tool' && input.kind !== 'preset-tool') {
    throw fail('INVALID_KIND', `Unsupported definition kind: ${String(input.kind)}`);
  }
  validateSlug(input.slug);
  if (typeof input.toolName !== 'string' || !TOOL_NAME_RE.test(input.toolName)) {
    throw fail('INVALID_TOOL_NAME', 'toolName must match /^subagent_[a-z0-9_]+$/');
  }

  if (input.kind === 'provider-tool') {
    if (input.codex !== undefined && typeof input.codex !== 'boolean') {
      throw fail('INVALID_INPUT', 'codex must be a boolean');
    }
    if (input.claudeConfigDir !== undefined) {
      if (
        typeof input.claudeConfigDir !== 'string' ||
        input.claudeConfigDir.length === 0 ||
        input.claudeConfigDir.length > 4096 ||
        /[\0\r\n]/.test(input.claudeConfigDir)
      ) {
        throw fail('INVALID_INPUT', 'claudeConfigDir is invalid');
      }
    }
    if (
      input.permissionMode !== undefined &&
      (typeof input.permissionMode !== 'string' ||
        !PERMISSION_MODE_RE.test(input.permissionMode))
    ) {
      throw fail('INVALID_INPUT', 'permissionMode is invalid');
    }
    validateModel(input.model, 'model');
  } else {
    if (typeof input.agentPreset !== 'string' || !PRESET_ID_RE.test(input.agentPreset)) {
      throw fail('INVALID_INPUT', 'agentPreset is invalid');
    }
    if (input.modelSelection !== undefined && typeof input.modelSelection !== 'boolean') {
      throw fail('INVALID_INPUT', 'modelSelection must be a boolean');
    }
    validateModel(input.agentOptions, 'agentOptions');
  }
}

/**
 * Render an `agentOptions:` YAML block for an already-validated model value.
 * Exported so the model-override generator (§9.3) can reuse the same template
 * instead of duplicating field quoting.
 */
export function renderAgentOptionsYaml(model, indent = 8) {
  const pad = ' '.repeat(indent);
  const lines = [
    `${pad}agentOptions:`,
    `${pad}  provider: ${model.provider}`,
    `${pad}  model: ${model.model}`,
  ];
  if (model.reasoningEffort !== undefined) {
    lines.push(`${pad}  reasoningEffort: ${model.reasoningEffort}`);
  }
  return lines.join('\n');
}

function renderProviderToolPatch(input) {
  const providerPackage = input.codex
    ? '@deepseek-ai/dsh-subagent-codex'
    : '@deepseek-ai/dsh-subagent-claude-code';
  const providerLines = [
    `    - id: subagent-${input.slug}`,
    `      name: '${providerPackage}'`,
    `      config:`,
    `        providerName: ${input.slug}`,
  ];
  if (!input.codex && input.claudeConfigDir !== undefined) {
    providerLines.push(`        env:`);
    providerLines.push(`          CLAUDE_CONFIG_DIR: ${JSON.stringify(input.claudeConfigDir)}`);
  }
  if (input.permissionMode !== undefined) {
    providerLines.push(`        permissionMode: ${input.permissionMode}`);
  }
  if (input.model !== undefined) {
    providerLines.push(`        model: ${input.model.model}`);
  }
  const toolLines = [
    `    - id: tool-subagent-${input.slug}`,
    `      name: '@deepseek-ai/dsh-tool-subagent'`,
    `      config:`,
    `        provider: ${input.slug}`,
    `        toolName: ${input.toolName}`,
    `        maxDepth: provider-managed`,
  ];
  return `- insert:\n${providerLines.join('\n')}\n${toolLines.join('\n')}\n`;
}

function renderPresetToolPatch(input) {
  const lines = [
    `- insert:`,
    `    - id: tool-subagent-${input.slug}`,
    `      name: '@deepseek-ai/dsh-tool-subagent'`,
    `      config:`,
    `        provider: spawn`,
    `        toolName: ${input.toolName}`,
    `        agentPreset: ${input.agentPreset}`,
  ];
  if (input.modelSelection === true) {
    lines.push(`        modelSelection: true`);
  }
  if (input.agentOptions !== undefined) {
    lines.push(renderAgentOptionsYaml(input.agentOptions, 8));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Validate `input` and write a generated definition bundle under
 * `<stateDir>/generated-bundles/<slug>/`. Returns its absolute directory and
 * package name. Throws an Error with a `.code` on validation/collision failure
 * before writing anything.
 */
export function generateDefinitionBundle(stateDir, input) {
  validateAddInput(input);

  const baseDir =
    typeof stateDir === 'string' && stateDir.length > 0 ? stateDir : resolveStateDir();
  const bundleName = `@agent-monitor-generated/${input.slug}`;
  const dir = path.resolve(baseDir, 'generated-bundles', input.slug);
  if (fs.existsSync(dir)) {
    throw fail('DUPLICATE_SLUG', `A generated bundle already exists for slug: ${input.slug}`);
  }

  const pkg = {
    name: bundleName,
    version: '1.0.0',
    private: true,
    type: 'module',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    agentMonitor: { ownedKind: 'definition', targetId: input.slug },
  };
  const patch =
    input.kind === 'provider-tool' ? renderProviderToolPatch(input) : renderPresetToolPatch(input);

  fs.mkdirSync(path.dirname(dir), { recursive: true });
  try {
    fs.mkdirSync(dir);
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      throw fail('DUPLICATE_SLUG', `A generated bundle already exists for slug: ${input.slug}`);
    }
    throw err;
  }
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), patch, 'utf8');
  return { dir, bundleName };
}

function normalizeOwned(marker) {
  if (!marker || typeof marker !== 'object') return 'foreign';
  if (marker.ownedKind === 'definition' || marker.ownedKind === 'app-generated') {
    return 'app-generated';
  }
  if (marker.ownedKind === 'override' || marker.ownedKind === 'app-override') {
    return 'app-override';
  }
  return 'foreign';
}

function markerCandidates(info) {
  const candidates = [info.agentMonitor];
  for (const key of ['packageJson', 'packageJSON', 'package', 'manifest', 'meta']) {
    const value = info[key];
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        candidates.push(parsed?.agentMonitor);
      } catch {
        // not raw package.json; ignore
      }
    } else if (value && typeof value === 'object') {
      candidates.push(value.agentMonitor);
    }
  }
  return candidates;
}

export function resolvedPackageDirs(info) {
  const dirs = [];
  const keys = [
    'dir',
    'directory',
    'bundleDir',
    'path',
    'root',
    'location',
    'resolvedDir',
    'packageDir',
    'source',
    'resolvedPath',
  ];
  for (const key of keys) {
    let value = info[key];
    if (typeof value !== 'string' || value.length === 0) continue;
    if (value.startsWith('file:')) {
      try {
        value = fileURLToPath(value);
      } catch {
        value = value.slice('file:'.length);
      }
    } else if (value.startsWith('link:')) {
      value = value.slice('link:'.length);
    }
    if (value.startsWith('~/')) value = path.join(os.homedir(), value.slice(2));
    if (!path.isAbsolute(value)) continue;
    if (path.basename(value) === 'package.json') value = path.dirname(value);
    dirs.push(value);
  }
  return dirs;
}

/**
 * Classify a plugin/bundle record by the app-owned marker in its package
 * metadata, or by reading `<resolved dir>/package.json` when the record does
 * not carry the raw package manifest itself.
 */
export function isAppOwnedBundle(pluginInfo) {
  if (!pluginInfo || typeof pluginInfo !== 'object') return 'foreign';
  for (const marker of markerCandidates(pluginInfo)) {
    const owned = normalizeOwned(marker);
    if (owned !== 'foreign') return owned;
  }
  for (const dir of resolvedPackageDirs(pluginInfo)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const owned = normalizeOwned(pkg?.agentMonitor);
      if (owned !== 'foreign') return owned;
    } catch {
      // unreadable/missing manifest is not evidence of ownership
    }
  }
  return 'foreign';
}

export function getPluginManager(ctx) {
  const pluginManager = ctx?.get?.('pluginManager') ?? ctx?.pluginManager;
  if (!pluginManager) {
    throw fail('PLUGIN_MANAGER_UNAVAILABLE', 'pluginManager service is not available');
  }
  return pluginManager;
}

function findBundleRecords(bundleName, plugins, bundles) {
  const bundle = bundles.find((item) => item && item.name === bundleName) ?? null;
  const matchedPlugins = plugins.filter(
    (plugin) =>
      plugin &&
      (plugin.bundleName === bundleName ||
        plugin.packageName === bundleName ||
        plugin.bundle === bundleName),
  );
  if (bundle && Array.isArray(bundle.rows)) {
    for (const plugin of plugins) {
      if (!plugin || matchedPlugins.includes(plugin)) continue;
      const matchesRow = bundle.rows.some(
        (row) =>
          row &&
          ((plugin.entryId && row.entryId === plugin.entryId) ||
            (plugin.patchId && row.rowId === plugin.patchId) ||
            (plugin.id && row.rowId === plugin.id)),
      );
      if (matchesRow) matchedPlugins.push(plugin);
    }
  }
  return { bundle, plugins: matchedPlugins };
}

function ownershipOf(bundle, plugins) {
  for (const candidate of [bundle, ...plugins]) {
    const kind = isAppOwnedBundle(candidate);
    if (kind === 'app-generated') return kind;
  }
  for (const candidate of [bundle, ...plugins]) {
    const kind = isAppOwnedBundle(candidate);
    if (kind !== 'foreign') return kind;
  }
  return 'foreign';
}

export async function addDefinition(ctx, input) {
  validateAddInput(input);
  const pluginManager = getPluginManager(ctx);
  if (typeof pluginManager.installBundle !== 'function') {
    throw fail('PLUGIN_MANAGER_UNAVAILABLE', 'pluginManager.installBundle is not available');
  }

  const tools = Array.isArray(ctx?.tools?.getAll?.()) ? ctx.tools.getAll() : [];
  if (tools.some((tool) => tool?.name === input.toolName)) {
    throw fail('DUPLICATE_TOOL_NAME', `A tool already exists with name: ${input.toolName}`);
  }

  if (typeof pluginManager.listBundles === 'function') {
    try {
      const bundles = await pluginManager.listBundles();
      const bundleName = `@agent-monitor-generated/${input.slug}`;
      if (
        Array.isArray(bundles) &&
        bundles.some(
          (bundle) =>
            typeof bundle?.name === 'string' &&
            (bundle.name === bundleName ||
              bundle.name === input.slug ||
              bundle.name.endsWith(`/${input.slug}`)),
        )
      ) {
        throw fail('DUPLICATE_SLUG', `A bundle already exists for slug: ${input.slug}`);
      }
    } catch (err) {
      if (err && err.code === 'DUPLICATE_SLUG') throw err;
      // A failed listing pre-check must not prevent a valid install.
    }
  }

  const { dir } = generateDefinitionBundle(resolveStateDir(), input);
  return await pluginManager.installBundle(dir, { enabled: true });
}

export async function removeDefinition(ctx, params) {
  const bundleName = params && typeof params === 'object' ? params.bundleName : undefined;
  if (typeof bundleName !== 'string' || bundleName.length === 0) {
    throw fail('INVALID_INPUT', 'bundleName is required');
  }
  const pluginManager = getPluginManager(ctx);
  if (typeof pluginManager.listPlugins !== 'function') {
    throw fail('PLUGIN_MANAGER_UNAVAILABLE', 'pluginManager.listPlugins is not available');
  }

  const rawPlugins = await pluginManager.listPlugins();
  const plugins = Array.isArray(rawPlugins) ? rawPlugins : [];
  let bundles = [];
  if (typeof pluginManager.listBundles === 'function') {
    try {
      const rawBundles = await pluginManager.listBundles();
      if (Array.isArray(rawBundles)) bundles = rawBundles;
    } catch {
      bundles = [];
    }
  }

  const { bundle, plugins: matchedPlugins } = findBundleRecords(bundleName, plugins, bundles);
  if (ownershipOf(bundle, matchedPlugins) !== 'app-generated') {
    throw fail('NOT_REMOVABLE', `Bundle is not app-generated and cannot be removed: ${bundleName}`);
  }
  if (typeof pluginManager.removeBundle !== 'function') {
    throw fail('PLUGIN_MANAGER_UNAVAILABLE', 'pluginManager.removeBundle is not available');
  }
  return await pluginManager.removeBundle(bundleName);
}

export async function setDefinitionEnabled(ctx, params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw fail('INVALID_INPUT', 'params must be an object');
  }
  const { entryId, bundleName, enabled } = params;
  if (typeof enabled !== 'boolean') {
    throw fail('INVALID_INPUT', 'enabled must be a boolean');
  }
  const pluginManager = getPluginManager(ctx);
  if (typeof entryId === 'string' && entryId.length > 0) {
    if (typeof pluginManager.setPluginEnabled !== 'function') {
      throw fail('PLUGIN_MANAGER_UNAVAILABLE', 'pluginManager.setPluginEnabled is not available');
    }
    return await pluginManager.setPluginEnabled(entryId, enabled);
  }
  if (typeof bundleName === 'string' && bundleName.length > 0) {
    if (typeof pluginManager.setBundleEnabled !== 'function') {
      throw fail('PLUGIN_MANAGER_UNAVAILABLE', 'pluginManager.setBundleEnabled is not available');
    }
    return await pluginManager.setBundleEnabled(bundleName, enabled);
  }
  throw fail('INVALID_INPUT', 'entryId or bundleName is required');
}
