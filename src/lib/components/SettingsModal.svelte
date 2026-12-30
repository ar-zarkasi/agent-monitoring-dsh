<script lang="ts">
  import { onMount } from 'svelte';
  import type { ControlStatus, Node, Settings, WizardState } from '../types';
  import { browserDemo, getWizardState, openStateDir, updateSettings } from '../api';
  import { t } from '../i18n';
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';
  import ConnectionStatus from './ConnectionStatus.svelte';
  let { settings, nodes, control = null, onclose, onsaved, onwizard, ondefinitions }: {
    settings: Settings; nodes: Node[]; control?: ControlStatus | null;
    onclose: () => void; onsaved: (settings: Settings) => void; onwizard: () => Promise<void>;
    ondefinitions?: () => void;
  } = $props();
  // The modal intentionally owns a draft; polling cannot overwrite unsaved edits.
  let minutes = $state(5), seconds = $state(1.5), includeExternal = $state(true);
  let hidden = $state<string[]>([]), theme = $state<Settings['theme']>('system');
  let connection = $state<WizardState | null>(null), error = $state(''), saving = $state(false), checking = $state(false), checked = $state(false);
  onMount(() => {
    minutes = settings.errorWindowMs / 60000;
    seconds = settings.refreshIntervalMs / 1000;
    includeExternal = settings.includeExternal;
    hidden = [...settings.hiddenLanes];
    theme = settings.theme;
    void test();
  });
  async function test() {
    checking = true; error = ''; checked = false;
    try { connection = await getWizardState(); checked = true; }
    catch (cause) { error = String(cause); }
    finally { checking = false; }
  }
  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) { error = t.invalidNumber; return; }
    saving = true; error = '';
    try {
      const next = await updateSettings({ errorWindowMs: Math.round(Math.min(86400000, Math.max(10000, minutes * 60000))),
        refreshIntervalMs: Math.round(Math.min(10000, Math.max(500, seconds * 1000))),
        includeExternal, hiddenLanes: hidden, theme });
      onsaved(next);
    } catch (cause) { error = String(cause); }
    finally { saving = false; }
  }
  async function setup() { try { await onwizard(); } catch (cause) { error = String(cause); } }
  async function openFolder() { try { await openStateDir(); } catch (cause) { error = String(cause); } }
</script>
<Modal title={t.settings} eyebrow="AGENT MONITORING" {onclose} busy={saving}>
  <form onsubmit={save}>
    <div class="modal-body">
      <div class="form-grid">
        <label for="error-window">{t.window}<input id="error-window" type="number" step="any" required bind:value={minutes} aria-describedby="window-help"/></label>
        <label for="refresh-interval">{t.interval} <span class="unit">({t.seconds})</span><input id="refresh-interval" type="number" min="0.5" max="10" step="0.1" required bind:value={seconds}/></label>
      </div>
      <p id="window-help" class="helper">{t.windowHelp}</p>
      <label class="toggle-row" for="external"><span><b>{t.include}</b><small>{t.externalHelp}</small></span><input class="switch" id="external" type="checkbox" bind:checked={includeExternal}/></label>
      <label class="theme-row" for="theme"><b>{t.theme}</b><select id="theme" bind:value={theme}><option value="system">{t.system}</option><option value="dark">{t.dark}</option><option value="light">{t.light}</option></select></label>
      <fieldset><legend>{t.hidden}</legend><p class="helper">{t.hiddenHelp}</p><div class="lane-options">
        {#each nodes.filter(n => n.kind !== 'lead') as node (node.id)}
          <label><input type="checkbox" value={node.id} bind:group={hidden}/><span>{node.name}</span></label>
        {/each}
      </div></fieldset>
      <section class="connection-block"><ConnectionStatus state={connection} path={settings.dshStatePath}/>
        <div class="row connection-actions"><button type="button" onclick={test} disabled={checking || saving}><Icon name="refresh"/>{checking ? t.checking : t.test}</button>
          {#if !browserDemo}<button type="button" onclick={openFolder} disabled={saving}>{t.folder}</button>{/if}
          {#if checked}<small role="status">{t.tested}</small>{/if}
        </div>
        <button type="button" class="text-button" onclick={setup} disabled={saving}>{t.setup}<span aria-hidden="true"> →</span></button>
      </section>
      <section class="definitions-block">
        <div class="row definitions-head">
          <div>
            <b>Subagent definitions</b>
            <small>Manage the subagent tools and presets DSH exposes.</small>
          </div>
          <button type="button" onclick={() => ondefinitions?.()} disabled={!control?.available}>
            Manage definitions
          </button>
        </div>
        {#if control && !control.available}
          <p class="helper unavailable">The control plane is unavailable{control.reason ? `: ${control.reason}` : '.'} Definitions stay read-only until DSH accepts control requests.</p>
        {/if}
      </section>
      {#if error}<div class="error-banner" role="alert">{error}</div>{/if}
    </div>
    <footer class="modal-footer"><button type="button" onclick={onclose} disabled={saving}>{t.cancel}</button><button class="primary" type="submit" disabled={saving}>{saving ? t.saving : t.save}</button></footer>
  </form>
</Modal>
<style>
  .form-grid {display:grid;grid-template-columns:1fr 1fr;gap:20px}.form-grid label {font-size:12px;font-weight:550}input[type=number] {width:100%;margin-top:8px}.unit {color:var(--secondary)}
  .toggle-row,.theme-row {display:flex;align-items:center;justify-content:space-between;gap:20px;padding:19px 0;border-bottom:1px solid var(--line);font-size:13px}.toggle-row small {display:block;margin-top:5px;max-width:360px}.theme-row select {min-width:150px}
  fieldset {border:0;padding:0;margin:22px 0}legend {padding:0;font-size:13px;font-weight:600}.lane-options {display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:14px}.lane-options label {display:flex;align-items:center;gap:9px;font-size:12px;color:var(--secondary);min-height:40px;padding:10px 12px;border:1px solid var(--line);border-radius:var(--radius-sm);cursor:pointer;transition:transform var(--motion-fast) var(--ease-ui),background-color var(--motion-fast) var(--ease-ui),border-color var(--motion-fast) var(--ease-ui)}
  .lane-options label:has(:checked) {background:var(--accent-soft);border-color:color-mix(in srgb,var(--teal) 35%,var(--line));color:var(--ink)}
  .lane-options label:focus-within {border-color:var(--teal)}
  @media(hover:hover) and (pointer:fine) {.lane-options label:hover {transform:translateY(-1px);background:var(--raised);border-color:var(--edge)}}
  .lane-options label:active {transform:translateY(1px)}
  @media(prefers-reduced-motion:reduce) {.lane-options label:hover,.lane-options label:active {transform:none}}
  .connection-block {border-top:1px solid var(--line);padding-top:22px}.connection-actions {margin:18px 0 8px;flex-wrap:wrap}.text-button {padding-left:0}
  .definitions-block {border-top:1px solid var(--line);padding-top:22px;margin-top:22px}
  .definitions-head {justify-content:space-between;gap:18px;flex-wrap:wrap}
  .definitions-head b {font-size:13px;font-weight:600}.definitions-head small {display:block;margin-top:5px;max-width:340px}
  .definitions-head button {font-size:12px}
  .unavailable {margin-top:14px}
  @media(max-width:430px){.form-grid {grid-template-columns:1fr}.lane-options {grid-template-columns:1fr}}
</style>
