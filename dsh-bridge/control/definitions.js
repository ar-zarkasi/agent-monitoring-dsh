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
const KINDS = ['provider-tool', 'preset-tool', 'preset-create-tool'];
// Free-text preset fields and the external SOUL.md size are capped (spec §9.2b).
const DISPLAY_TEXT_MAX = 2000;
const SOUL_MAX_BYTES = 262144;

export function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** DSH pluginManager methods resolve with ChangeResult instead of throwing;
 * a failed application must become a visible control-plane error. */
function ensureApplicationSucceeded(result) {
  if (result && typeof result === 'object' && result.application === 'failed') {
    const code = typeof result.error?.code === 'string' && result.error.code.length > 0
      ? result.error.code
      : 'PLUGIN_MANAGER_FAILED';
    const message = typeof result.error?.message === 'string' && result.error.message.length > 0
      ? result.error.message
      : `plugin manager failed: ${code}`;
    throw fail(code, message);
  }
  return result;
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
  if (!KINDS.includes(input.kind)) {
    throw fail('INVALID_KIND', `Unsupported definition kind: ${String(input.kind)}`);
  }
  validateSlug(input.slug);
  if (input.kind === 'preset-create-tool') return validatePresetCreateInput(input);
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
  return input;
}

// Resolve symlinks before the $HOME check so a link cannot point outside it.
function resolveUnderHome(candidate, want, maxBytes) {
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) {
    return { ok: false, code: 'INVALID_PATH', message: 'path must be an absolute path' };
  }
  let real;
  let stat;
  try {
    real = fs.realpathSync(candidate);
    stat = fs.statSync(real);
  } catch {
    return { ok: false, code: 'INVALID_PATH', message: `path does not exist: ${candidate}` };
  }
  if (!real.startsWith(fs.realpathSync(os.homedir()) + path.sep)) {
    return { ok: false, code: 'INVALID_PATH', message: 'path must resolve inside the home directory' };
  }
  if (want === 'file' ? !stat.isFile() : !stat.isDirectory()) {
    return { ok: false, code: 'INVALID_PATH', message: `path must be a ${want}` };
  }
  if (stat.size > maxBytes) {
    return { ok: false, code: 'INVALID_PATH', message: `file exceeds ${maxBytes} bytes` };
  }
  return { ok: true, real };
}

/**
 * Validate the persona and skill paths of a `preset-create-tool` input and
 * return the symlink-resolved paths. Nothing is written here.
 */
export function validatePersonaAndSkillPaths(input) {
  const persona = input.persona;
  const hasText = persona?.text !== undefined;
  const hasPath = persona?.soulPath !== undefined;
  if (!persona || typeof persona !== 'object' || hasText === hasPath) {
    return {
      ok: false,
      code: 'INVALID_PERSONA',
      message: 'persona must have exactly one of text or soulPath',
    };
  }
  if (hasText && (typeof persona.text !== 'string' || persona.text.trim().length === 0)) {
    return { ok: false, code: 'INVALID_PERSONA', message: 'persona.text must be a non-empty string' };
  }

  let soulReadPath = null;
  if (hasPath) {
    const soul = resolveUnderHome(persona.soulPath, 'file', SOUL_MAX_BYTES);
    if (!soul.ok) return soul;
    soulReadPath = soul.real;
  }

  if (input.skillDirs !== undefined && !Array.isArray(input.skillDirs)) {
    return { ok: false, code: 'INVALID_PATH', message: 'skillDirs must be an array of absolute paths' };
  }
  const skillReadPaths = [];
  for (const dir of input.skillDirs ?? []) {
    const skill = resolveUnderHome(dir, 'directory', Infinity);
    if (!skill.ok) return skill;
    skillReadPaths.push(skill.real);
  }
  return { ok: true, soulReadPath, skillReadPaths };
}

function validatePresetCreateInput(input) {
  const toolName = input.toolName ?? `subagent_${input.slug.replace(/-/g, '_')}`;
  if (!TOOL_NAME_RE.test(toolName)) {
    throw fail('INVALID_TOOL_NAME', 'toolName must match /^subagent_[a-z0-9_]+$/');
  }
  for (const field of ['displayName', 'description']) {
    const value = input[field];
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > DISPLAY_TEXT_MAX) {
      throw fail('INVALID_INPUT', `${field} must be non-empty and at most ${DISPLAY_TEXT_MAX} characters`);
    }
  }
  if (input.modelSelection !== undefined && typeof input.modelSelection !== 'boolean') {
    throw fail('INVALID_INPUT', 'modelSelection must be a boolean');
  }
  validateModel(input.agentOptions, 'agentOptions');

  const checked = validatePersonaAndSkillPaths(input);
  if (!checked.ok) throw fail(checked.code, checked.message);
  return { ...input, toolName, soulReadPath: checked.soulReadPath, skillReadPaths: checked.skillReadPaths };
}

// JSON strings are valid YAML double-quoted scalars, so this quotes free text
// safely without a YAML dependency. U+2028/2029 are escaped for YAML 1.1 parsers.
function yamlQuote(value) {
  return JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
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

function presetToolRowLines(input, agentPreset) {
  const lines = [
    `    - id: tool-subagent-${input.slug}`,
    `      name: '@deepseek-ai/dsh-tool-subagent'`,
    `      config:`,
    `        provider: spawn`,
    `        toolName: ${input.toolName}`,
    `        agentPreset: ${agentPreset}`,
  ];
  if (input.modelSelection === true) {
    lines.push(`        modelSelection: true`);
  }
  if (input.agentOptions !== undefined) {
    lines.push(renderAgentOptionsYaml(input.agentOptions, 8));
  }
  return lines;
}

function renderPresetToolPatch(input) {
  return `- insert:\n${presetToolRowLines(input, input.agentPreset).join('\n')}\n`;
}

// Fixed plugin graph copied field-for-field from coding-agent-presets/cordis.patch.yml
// (spec §9.2b). Only persona, skill dirs, names and the tool row vary.
function renderPresetCreatePatch(input, dir) {
  const soulPath = input.soulReadPath ?? path.join(dir, 'SOUL.md');
  const personaExpr = `process.getBuiltinModule('node:fs').readFileSync(${JSON.stringify(soulPath)}, 'utf8')`;
  const skillDirs = input.skillReadPaths.map(yamlQuote).join(', ');
  const lines = [
    `- insert:`,
    `    - id: preset-${input.slug}`,
    `      name: '@deepseek-ai/dsh-agent-preset'`,
    `      config:`,
    `        id: ${input.slug}`,
    `        name: ${yamlQuote(input.displayName)}`,
    `        description: ${yamlQuote(input.description)}`,
    `        plugins:`,
    `          - id: persona`,
    `            name: '@deepseek-ai/dsh-persona'`,
    `            config:`,
    `              prefix: !!js ${yamlQuote(personaExpr)}`,
    `          - id: agent-instructions`,
    `            name: '@deepseek-ai/dsh-agent-instructions'`,
    `            config:`,
    `              maxBytes: 65536`,
    `          - id: tool-bash`,
    `            name: '@deepseek-ai/dsh-tool-bash'`,
    `            disabled: !!js process.platform === 'win32'`,
    `          - id: tool-pwsh`,
    `            name: '@deepseek-ai/dsh-tool-pwsh'`,
    `            disabled: !!js process.platform !== 'win32'`,
    `          - id: tool-fs`,
    `            name: '@deepseek-ai/dsh-tool-fs'`,
    `          - id: tool-fs-search`,
    `            name: '@deepseek-ai/dsh-tool-fs-search'`,
    `            config:`,
    `              sampleOverCapGlobResults: false`,
    `          - id: tool-jobs`,
    `            name: '@deepseek-ai/dsh-tool-jobs'`,
    `          - id: skill-filesystem`,
    `            name: '@deepseek-ai/dsh-skill-filesystem'`,
    `            config:`,
    `              includeDefaultRoots: false`,
    `              customSkillDirs: [${skillDirs}]`,
    `          - id: tool-skill`,
    `            name: '@deepseek-ai/dsh-tool-skill'`,
    `          - id: tool-todo`,
    `            name: '@deepseek-ai/dsh-tool-todo'`,
    `            config:`,
    `              allowParallelInProgress: true`,
    `          - id: tool-web`,
    `            name: '@deepseek-ai/dsh-tool-web'`,
    `            config:`,
    `              fetch: true`,
    `              searchTimeoutMs: 60000`,
    `          - id: compaction`,
    `            name: cordis:group`,
    `            group: true`,
    `            isolate:`,
    `              compaction: true`,
    `              toolResultPruner: true`,
    `            config:`,
    `              - id: compaction-basic`,
    `                name: '@deepseek-ai/dsh-compaction-basic'`,
    `              - id: command-compact`,
    `                name: '@deepseek-ai/dsh-command-compact'`,
    `              - id: tool-result-pruner`,
    `                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'`,
    `                config:`,
    `                  thresholdChars: 8192`,
    `                  headChars: 4096`,
    `                  tailChars: 1024`,
    ...presetToolRowLines(input, input.slug),
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Validate `input` and write a generated definition bundle under
 * `<stateDir>/generated-bundles/<slug>/`. Returns its absolute directory and
 * package name. Throws an Error with a `.code` on validation/collision failure
 * before writing anything.
 */
export function generateDefinitionBundle(stateDir, input) {
  const checked = validateAddInput(input);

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
  let patch;
  if (input.kind === 'provider-tool') patch = renderProviderToolPatch(input);
  else if (input.kind === 'preset-tool') patch = renderPresetToolPatch(input);
  else patch = renderPresetCreatePatch(checked, dir);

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
  if (checked.kind === 'preset-create-tool' && checked.persona.text !== undefined) {
    fs.writeFileSync(path.join(dir, 'SOUL.md'), checked.persona.text, 'utf8');
  }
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

async function assertNoPresetIdCollision(pluginManager, slug) {
  if (typeof pluginManager.listPlugins !== 'function') {
    throw fail('PLUGIN_MANAGER_UNAVAILABLE', 'pluginManager.listPlugins is not available');
  }
  // Fail closed: an unreadable preset list must not allow a silent overwrite.
  const plugins = await pluginManager.listPlugins();
  if (Array.isArray(plugins) && plugins.some((plugin) => plugin?.config?.id === slug)) {
    throw fail('DUPLICATE_SLUG', `A preset with id ${slug} already exists`);
  }
}

export async function addDefinition(ctx, input) {
  const checked = validateAddInput(input);
  const pluginManager = getPluginManager(ctx);
  if (typeof pluginManager.installBundle !== 'function') {
    throw fail('PLUGIN_MANAGER_UNAVAILABLE', 'pluginManager.installBundle is not available');
  }

  const tools = Array.isArray(ctx?.tools?.getAll?.()) ? ctx.tools.getAll() : [];
  if (tools.some((tool) => tool?.name === checked.toolName)) {
    throw fail('DUPLICATE_TOOL_NAME', `A tool already exists with name: ${checked.toolName}`);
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

  if (checked.kind === 'preset-create-tool') {
    await assertNoPresetIdCollision(pluginManager, checked.slug);
  }

  const { dir } = generateDefinitionBundle(resolveStateDir(), input);
  return ensureApplicationSucceeded(await pluginManager.installBundle(dir, { enabled: true }));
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
  return ensureApplicationSucceeded(await pluginManager.removeBundle(bundleName));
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
    return ensureApplicationSucceeded(await pluginManager.setPluginEnabled(entryId, enabled));
  }
  if (typeof bundleName === 'string' && bundleName.length > 0) {
    if (typeof pluginManager.setBundleEnabled !== 'function') {
      throw fail('PLUGIN_MANAGER_UNAVAILABLE', 'pluginManager.setBundleEnabled is not available');
    }
    return ensureApplicationSucceeded(await pluginManager.setBundleEnabled(bundleName, enabled));
  }
  throw fail('INVALID_INPUT', 'entryId or bundleName is required');
}
