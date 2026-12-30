<script lang="ts">
  import { onMount } from 'svelte';
  import type { AddDefinitionInput, Definition } from '../types';
  import {
    addDefinition, getControlStatus, listDefinitions, removeDefinition,
    setDefinitionDefaultModel, setDefinitionEnabled, errorText
  } from '../control-api';
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';

  let { onclose }: { onclose?: () => void } = $props();

  /* Server state */
  let rows = $state<Definition[]>([]);
  let loading = $state(true);
  let listError = $state('');
  let available = $state(false);
  let reason = $state('');

  /* Per-row UI state. Errors are kept next to the control that caused them
     (spec §12.2): the DSH error code is the whole point of the message. */
  let busy = $state<string | null>(null);
  let rowErrors = $state<Record<string, string>>({});
  let notices = $state<Record<string, string>>({});
  let editing = $state<string | null>(null);
  let draftProvider = $state('');
  let draftModel = $state('');
  let draftEffort = $state('');

  /* Add form */
  let adding = $state(false);
  let addError = $state('');
  let addBusy = $state(false);
  let kind = $state<'provider-tool' | 'preset-tool' | 'preset-create-tool'>('preset-create-tool');
  let slug = $state('');
  let toolName = $state('');
  let claudeConfigDir = $state('');
  let codex = $state(false);
  let permissionMode = $state('');
  let agentPreset = $state('');
  let displayName = $state('');
  let description = $state('');
  let personaMode = $state<'text' | 'soulPath'>('text');
  let personaText = $state('');
  let soulPath = $state('');
  let skillDirs = $state<string[]>([]);
  let skillDirInput = $state('');
  let modelSelection = $state(false);
  let provider = $state('');
  let model = $state('');
  let effort = $state('');

  const ownedLabel = (owned: string) =>
    owned === 'app-generated' ? 'Generated here' : owned === 'app-override' ? 'Overridden here' : 'Foreign';
  const kindLabel = (kind: string) =>
    kind === 'provider-tool' ? 'Provider tool' : kind === 'preset-tool' ? 'Preset tool' : 'Other';
  const removeHint = 'Only definitions this app generated can be removed. This one belongs to another bundle.';
  const modelOf = (row: Definition) =>
    row.model ? `${row.model.provider}${row.model.model ? `/${row.model.model}` : ''}` : 'no model set';

  onMount(() => { void load(); });

  async function load() {
    loading = true; listError = '';
    try {
      const [status, definitions] = await Promise.all([getControlStatus(), listDefinitions()]);
      available = status.available;
      reason = status.reason ?? '';
      rows = definitions;
    } catch (cause) {
      listError = errorText(cause);
      available = false;
      reason = errorText(cause);
    } finally {
      loading = false;
    }
  }

  function clearRow(id: string) {
    const { [id]: _drop, ...rest } = rowErrors;
    rowErrors = rest;
    const { [id]: _dropNotice, ...restNotices } = notices;
    notices = restNotices;
  }

  async function toggle(row: Definition, enabled: boolean) {
    busy = row.id; clearRow(row.id);
    try {
      const outcome = await setDefinitionEnabled(row.entryId ?? row.id, enabled);
      notices = { ...notices, [row.id]: outcome.application === 'restart-required'
        ? `Applies after DSH restarts${outcome.restartReason ? ` — ${outcome.restartReason}` : ''}`
        : 'Enabled state updated.' };
      await load();
    } catch (cause) {
      rowErrors = { ...rowErrors, [row.id]: errorText(cause) };
    } finally {
      busy = null;
    }
  }

  function openModelEditor(row: Definition) {
    editing = row.id; clearRow(row.id);
    draftProvider = row.model?.provider ?? '';
    draftModel = row.model?.model ?? '';
    draftEffort = row.model?.reasoningEffort ?? '';
  }

  async function saveDefaultModel(row: Definition) {
    if (!draftProvider.trim()) { rowErrors = { ...rowErrors, [row.id]: 'Provider is required.' }; return; }
    busy = row.id; clearRow(row.id);
    try {
      const outcome = await setDefinitionDefaultModel(
        row.id, draftProvider.trim(), draftModel.trim(), draftEffort.trim() || undefined);
      notices = { ...notices, [row.id]: outcome.application === 'restart-required'
        ? `Applies after DSH restarts${outcome.restartReason ? ` — ${outcome.restartReason}` : ''}`
        : 'Default model updated.' };
      editing = null;
      await load();
    } catch (cause) {
      rowErrors = { ...rowErrors, [row.id]: errorText(cause) };
    } finally {
      busy = null;
    }
  }

  async function remove(row: Definition) {
    if (!row.bundleName) { rowErrors = { ...rowErrors, [row.id]: 'This definition has no bundle to remove.' }; return; }
    busy = row.id; clearRow(row.id);
    try {
      const outcome = await removeDefinition(row.bundleName);
      notices = { ...notices, [row.id]: outcome.application === 'restart-required'
        ? `Applies after DSH restarts${outcome.restartReason ? ` — ${outcome.restartReason}` : ''}`
        : 'Definition removed.' };
      await load();
    } catch (cause) {
      rowErrors = { ...rowErrors, [row.id]: errorText(cause) };
    } finally {
      busy = null;
    }
  }

  function addSkillDir() {
    const value = skillDirInput.trim();
    if (!value || skillDirs.includes(value)) { skillDirInput = ''; return; }
    skillDirs = [...skillDirs, value];
    skillDirInput = '';
  }

  function resetForm() {
    addError = ''; addBusy = false; kind = 'preset-create-tool'; slug = ''; toolName = '';
    claudeConfigDir = ''; codex = false; permissionMode = ''; agentPreset = '';
    displayName = ''; description = ''; personaMode = 'text'; personaText = ''; soulPath = '';
    skillDirs = []; skillDirInput = ''; modelSelection = false; provider = ''; model = ''; effort = '';
  }

  function buildInput(): AddDefinitionInput | null {
    const slugValue = slug.trim();
    if (!slugValue) { addError = 'Slug is required.'; return null; }
    const options = provider.trim()
      ? { provider: provider.trim(), model: model.trim(), ...(effort.trim() ? {reasoningEffort: effort.trim()} : {}) }
      : undefined;
    if (kind === 'provider-tool') {
      if (!toolName.trim()) { addError = 'Tool name is required.'; return null; }
      return {
        kind: 'provider-tool', slug: slugValue, toolName: toolName.trim(),
        ...(claudeConfigDir.trim() ? {claudeConfigDir: claudeConfigDir.trim()} : {}),
        ...(codex ? {codex: true} : {}),
        ...(permissionMode.trim() ? {permissionMode: permissionMode.trim()} : {}),
        ...(options ? {model: options} : {})
      };
    }
    if (kind === 'preset-tool') {
      if (!agentPreset.trim()) { addError = 'Agent preset is required.'; return null; }
      if (!toolName.trim()) { addError = 'Tool name is required.'; return null; }
      return {
        kind: 'preset-tool', slug: slugValue, agentPreset: agentPreset.trim(), toolName: toolName.trim(),
        ...(modelSelection ? {modelSelection: true} : {}),
        ...(options ? {agentOptions: options} : {})
      };
    }
    if (!displayName.trim()) { addError = 'Display name is required.'; return null; }
    if (!description.trim()) { addError = 'Description is required.'; return null; }
    if (personaMode === 'text' && !personaText.trim()) { addError = 'Persona text is required.'; return null; }
    if (personaMode === 'soulPath' && !soulPath.trim()) { addError = 'SOUL.md path is required.'; return null; }
    const persona = personaMode === 'text'
      ? { text: personaText.trim() }
      : { soulPath: soulPath.trim() };
    return {
      kind: 'preset-create-tool', slug: slugValue, displayName: displayName.trim(),
      description: description.trim(), persona,
      ...(skillDirs.length ? {skillDirs} : {}),
      ...(toolName.trim() ? {toolName: toolName.trim()} : {}),
      ...(modelSelection ? {modelSelection: true} : {}),
      ...(options ? {agentOptions: options} : {})
    };
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    addError = '';
    const input = buildInput();
    if (!input) return;
    addBusy = true;
    try {
      await addDefinition(input);
      adding = false;
      resetForm();
      await load();
    } catch (cause) {
      addError = errorText(cause);
    } finally {
      addBusy = false;
    }
  }
</script>

<Modal title="Subagent definitions" eyebrow="AGENT MONITORING" {onclose} busy={addBusy}>
  <div class="modal-body">
    {#if !available}
      <div class="unavailable" role="status">
        <b>Control plane unavailable</b>
        <span>{reason || 'The DSH control channel did not respond. Definitions are read-only until it is back.'}</span>
      </div>
    {/if}
    {#if listError}<div class="error-banner" role="alert">{listError}</div>{/if}

    {#if loading}
      <p class="helper">Loading definitions…</p>
    {:else if rows.length === 0}
      <p class="helper">No subagent definitions found. Add one below to expose a subagent tool to DSH.</p>
    {:else}
      <ul class="definitions">
        {#each rows as row (row.id)}
          <li class="definition">
            <div class="definition-head">
              <div class="definition-title">
                <b class="mono">{row.toolName ?? row.id}</b>
                <span class="chip">{kindLabel(row.kind)}</span>
                <span class={row.owned === 'app-generated' ? 'chip owned' : 'chip'}>{ownedLabel(row.owned)}</span>
              </div>
              <label class="switch-row" for="enabled-{row.id}">
                <span>{row.enabled ? 'Enabled' : 'Disabled'}</span>
                <input class="switch" id="enabled-{row.id}" type="checkbox" checked={row.enabled}
                  disabled={!available || busy === row.id}
                  onchange={(event) => toggle(row, event.currentTarget.checked)}/>
              </label>
            </div>
            <p class="definition-meta">
              <span class="mono">{row.bundleName ?? 'no bundle'}</span>
              <span>·</span>
              <span>{modelOf(row)}</span>
              {#if row.presetId}<span>·</span><span>preset <span class="mono">{row.presetId}</span></span>{/if}
            </p>
            <div class="definition-actions">
              <button type="button" onclick={() => openModelEditor(row)} disabled={!available || busy === row.id}>
                Change default model
              </button>
              <span class="remove-wrap" title={row.removable ? 'Remove this definition' : removeHint}>
                <button type="button" onclick={() => remove(row)} disabled={!row.removable || !available || busy === row.id}
                  aria-describedby={row.removable ? undefined : `remove-hint-${row.id}`}>Remove</button>
              </span>
            </div>
            {#if !row.removable}<small id="remove-hint-{row.id}" class="hint">{removeHint}</small>{/if}
            {#if editing === row.id}
              <div class="model-editor">
                <div class="model-fields">
                  <label for="model-provider-{row.id}">Provider<input id="model-provider-{row.id}" type="text" bind:value={draftProvider} placeholder="anthropic"/></label>
                  <label for="model-name-{row.id}">Model<input id="model-name-{row.id}" type="text" bind:value={draftModel} placeholder="model id"/></label>
                  <label for="model-effort-{row.id}">Reasoning effort<input id="model-effort-{row.id}" type="text" bind:value={draftEffort} placeholder="optional"/></label>
                </div>
                <div class="row model-buttons">
                  <button type="button" class="primary" onclick={() => saveDefaultModel(row)} disabled={busy === row.id}>Save model</button>
                  <button type="button" onclick={() => editing = null} disabled={busy === row.id}>Cancel</button>
                </div>
              </div>
            {/if}
            {#if notices[row.id]}<p class="notice" role="status">{notices[row.id]}</p>{/if}
            {#if rowErrors[row.id]}<p class="row-error" role="alert">{rowErrors[row.id]}</p>{/if}
          </li>
        {/each}
      </ul>
    {/if}

    {#if adding}
      <form class="add-form" onsubmit={submit}>
        <h3>Add definition</h3>
        <fieldset class="kind-choice">
          <legend>Kind</legend>
          <label class={{ chosen: kind === 'provider-tool' }}>
            <input type="radio" name="kind" value="provider-tool" bind:group={kind}/>
            <span><b>Provider tool</b><small>Point a new subagent tool at a provider (Claude, Codex).</small></span>
          </label>
          <label class={{ chosen: kind === 'preset-tool' }}>
            <input type="radio" name="kind" value="preset-tool" bind:group={kind}/>
            <span><b>Preset tool</b><small>Point a new subagent tool at an existing preset.</small></span>
          </label>
          <label class={{ chosen: kind === 'preset-create-tool' }}>
            <input type="radio" name="kind" value="preset-create-tool" bind:group={kind}/>
            <span><b>Create a new internal preset</b><small>Author a persona, then expose it as a subagent tool.</small></span>
          </label>
        </fieldset>

        <div class="fields">
          <label for="add-slug">Slug<input id="add-slug" type="text" bind:value={slug} placeholder="researcher"/></label>
          {#if kind === 'provider-tool'}
            <label for="add-tool">Tool name<input id="add-tool" type="text" bind:value={toolName} placeholder="subagent_researcher"/></label>
            <label for="add-claude-dir">Claude config dir<input id="add-claude-dir" type="text" bind:value={claudeConfigDir} placeholder="~/.claude"/></label>
            <label for="add-permission">Permission mode<input id="add-permission" type="text" bind:value={permissionMode} placeholder="optional"/></label>
            <label class="check" for="add-codex"><input id="add-codex" type="checkbox" bind:checked={codex}/><span>Codex provider</span></label>
          {:else if kind === 'preset-tool'}
            <label for="add-preset">Agent preset<input id="add-preset" type="text" bind:value={agentPreset} placeholder="go-engineer"/></label>
            <label for="add-tool">Tool name<input id="add-tool" type="text" bind:value={toolName} placeholder="subagent_researcher"/></label>
          {:else}
            <label for="add-display">Display name<input id="add-display" type="text" bind:value={displayName} placeholder="Researcher"/></label>
            <label for="add-description">Description<input id="add-description" type="text" bind:value={description} placeholder="What this subagent is for"/></label>
            <label for="add-tool">Tool name<input id="add-tool" type="text" bind:value={toolName} placeholder="subagent_researcher (optional)"/></label>
          {/if}
        </div>

        {#if kind === 'preset-create-tool'}
          <fieldset class="persona-choice">
            <legend>Persona</legend>
            <label class={{ chosen: personaMode === 'text' }}>
              <input type="radio" name="persona" value="text" bind:group={personaMode}/><span>Inline text</span>
            </label>
            <label class={{ chosen: personaMode === 'soulPath' }}>
              <input type="radio" name="persona" value="soulPath" bind:group={personaMode}/><span>Existing SOUL.md file</span>
            </label>
            {#if personaMode === 'text'}
              <label for="add-persona-text">Persona text<textarea id="add-persona-text" rows="5" bind:value={personaText} placeholder="You are…"></textarea></label>
            {:else}
              <label for="add-soul-path">SOUL.md path<input id="add-soul-path" type="text" bind:value={soulPath} placeholder="~/agents/researcher/SOUL.md"/></label>
              <p class="helper">The path must resolve inside your home directory. The bridge rejects anything else with INVALID_PATH.</p>
            {/if}
          </fieldset>
          <fieldset class="skill-dirs">
            <legend>Skill directories</legend>
            <div class="row skill-input">
              <input type="text" aria-label="Skill directory path" bind:value={skillDirInput} placeholder="~/agents/skills"/>
              <button type="button" onclick={addSkillDir}>Add</button>
            </div>
            {#if skillDirs.length}
              <ul class="skill-list">
                {#each skillDirs as dir (dir)}
                  <li><span class="mono">{dir}</span><button type="button" aria-label="Remove {dir}" onclick={() => skillDirs = skillDirs.filter(item => item !== dir)}>×</button></li>
                {/each}
              </ul>
            {/if}
          </fieldset>
        {/if}

        {#if kind !== 'provider-tool'}
          <label class="check" for="add-model-selection">
            <input id="add-model-selection" type="checkbox" bind:checked={modelSelection}/><span>Let the caller pick the model</span>
          </label>
        {/if}
        <div class="fields">
          <label for="add-provider">Provider<input id="add-provider" type="text" bind:value={provider} placeholder="anthropic (optional)"/></label>
          <label for="add-model">Model<input id="add-model" type="text" bind:value={model} placeholder="model id (optional)"/></label>
          <label for="add-effort">Reasoning effort<input id="add-effort" type="text" bind:value={effort} placeholder="optional"/></label>
        </div>

        {#if addError}<p class="row-error" role="alert">{addError}</p>{/if}
        <div class="row add-actions">
          <button class="primary" type="submit" disabled={addBusy || !available}>{addBusy ? 'Adding…' : 'Add definition'}</button>
          <button type="button" onclick={() => { adding = false; resetForm(); }} disabled={addBusy}>Cancel</button>
        </div>
      </form>
    {:else}
      <div class="add-bar">
        <p class="helper">Adding a definition installs a generated bundle into DSH. It applies immediately, or after a DSH restart if the profile has no hot reload.</p>
        <button type="button" onclick={() => { adding = true; addError = ''; }} disabled={!available}>Add definition</button>
      </div>
    {/if}
  </div>
  <footer class="modal-footer">
    <button type="button" onclick={onclose}>Close</button>
  </footer>
</Modal>

<style>
  .unavailable {display:flex;flex-direction:column;gap:6px;background:var(--raised);border:1px solid var(--edge);border-radius:var(--radius-md);padding:14px 16px;margin-bottom:18px}
  .unavailable b {font-size:12px}.unavailable span {font-size:11px;color:var(--secondary);line-height:1.7;overflow-wrap:anywhere}
  .definitions {list-style:none;margin:0 0 18px;padding:0;display:grid;gap:10px}
  .definition {border:1px solid var(--line);border-radius:var(--radius-md);padding:14px 16px;background:var(--panel)}
  .definition-head {display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap}
  .definition-title {display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
  .definition-title b {font-size:12px;font-weight:600;overflow-wrap:anywhere}
  .chip.owned {color:var(--teal);border-color:color-mix(in srgb,var(--teal) 30%,transparent)}
  .switch-row {display:flex;align-items:center;gap:9px;font-size:11px;color:var(--secondary);flex:none}
  .definition-meta {margin:9px 0 0;font-size:11px;color:var(--muted);display:flex;gap:7px;flex-wrap:wrap;overflow-wrap:anywhere}
  .definition-actions {display:flex;gap:8px;margin-top:13px;flex-wrap:wrap}
  .definition-actions button {font-size:11px;padding:6px 10px}
  .remove-wrap {display:inline-flex}
  .hint {display:block;margin-top:8px;line-height:1.6}
  .model-editor {margin-top:13px;padding-top:13px;border-top:1px solid var(--line);display:grid;gap:12px}
  .model-fields,.fields {display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
  .model-fields label,.fields label {font-size:11px;font-weight:550;display:grid;gap:6px}
  .model-fields input,.fields input,.persona-choice textarea {background:var(--bg);border:1px solid var(--edge);color:var(--ink);padding:8px 10px;border-radius:var(--radius-sm);width:100%;font:inherit}
  .persona-choice textarea {resize:vertical;margin-top:6px}
  .model-buttons {justify-content:flex-end}
  .notice {margin:11px 0 0;font-size:11px;color:var(--teal)}
  .row-error {margin:11px 0 0;font-size:11px;color:var(--red);line-height:1.7;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .add-bar {display:flex;align-items:center;justify-content:space-between;gap:16px;padding-top:16px;border-top:1px solid var(--line);flex-wrap:wrap}
  .add-bar .helper {margin:0;flex:1 1 260px}
  .add-form {padding-top:16px;border-top:1px solid var(--line);display:grid;gap:16px}
  .add-form h3 {font-size:12px}
  .kind-choice,.persona-choice,.skill-dirs {border:1px solid var(--line);border-radius:var(--radius-md);padding:12px 14px;margin:0;display:grid;gap:9px}
  .kind-choice legend,.persona-choice legend,.skill-dirs legend {padding:0 6px;font-size:11px;font-weight:600;color:var(--secondary)}
  .kind-choice label,.persona-choice label {display:flex;align-items:flex-start;gap:9px;font-size:12px;cursor:pointer;padding:8px 10px;border-radius:var(--radius-sm);border:1px solid transparent}
  .kind-choice label.chosen,.persona-choice label.chosen {border-color:color-mix(in srgb,var(--teal) 35%,var(--line));background:var(--accent-soft)}
  .kind-choice label span {display:grid;gap:3px}
  .kind-choice small {font-size:10px;color:var(--muted);line-height:1.6}
  .persona-choice label {align-items:center}
  .check {display:flex;align-items:center;gap:9px;font-size:11px;color:var(--secondary)}
  .skill-input input {flex:1 1 auto;background:var(--bg);border:1px solid var(--edge);color:var(--ink);padding:8px 10px;border-radius:var(--radius-sm);font:inherit}
  .skill-list {list-style:none;margin:8px 0 0;padding:0;display:grid;gap:6px}
  .skill-list li {display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:11px;color:var(--secondary);background:var(--raised);border-radius:var(--radius-sm);padding:6px 10px}
  .skill-list button {padding:2px 8px;font-size:12px}
  .add-actions {justify-content:flex-end}
</style>
