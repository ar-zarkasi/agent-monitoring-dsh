<script lang="ts">
  import { onMount } from 'svelte';
  import type { PluginInstallStatus, Settings, WizardState } from '../types';
  import { completeWizard, getPluginInstallStatus, getWizardState, installDshPlugins } from '../api';
  import { t } from '../i18n';
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';
  import ConnectionStatus from './ConnectionStatus.svelte';
  let { initial, oncomplete, onclose }: { initial: WizardState; oncomplete: (settings: Settings) => void; onclose?: () => void } = $props();
  let checkedState = $state<WizardState | null>(null), error = $state(''), checking = $state(false), saving = $state(false), checked = $state(false);
  let pluginStatus = $state<PluginInstallStatus | null>(null), installing = $state(false), pluginError = $state('');
  let connection = $derived(checkedState ?? initial);
  let pluginLabel = $derived(pluginStatus ? (!pluginStatus.resourcesAvailable ? t.pluginUnavailable
    : !pluginStatus.staged ? t.pluginNotInstalled
    : pluginStatus.stagedVersion !== pluginStatus.bundledVersion ? t.pluginUpdateAvailable : t.pluginInstalled) : '');
  function message(cause: unknown) { return cause instanceof Error ? cause.message : String(cause); }
  async function loadPluginStatus() {
    try { pluginStatus = await getPluginInstallStatus(); }
    catch (cause) { pluginError = message(cause); }
  }
  onMount(loadPluginStatus);
  async function test() {
    checking = true; error = ''; checked = false;
    try { checkedState = await getWizardState(); checked = true; }
    catch (cause) { error = message(cause); }
    finally { checking = false; }
  }
  async function install() {
    installing = true; pluginError = '';
    try {
      await installDshPlugins();
      try { pluginStatus = await getPluginInstallStatus(); } catch { /* keep previous status */ }
      installing = false;
      await test();
    } catch (cause) {
      pluginError = message(cause);
    } finally { installing = false; }
  }
  async function finish(mode?: 'connected' | 'external-only') {
    saving = true; error = '';
    try { oncomplete(await completeWizard(mode ?? (connection.bridgeOnline ? 'connected' : 'external-only'))); }
    catch (cause) { error = message(cause); }
    finally { saving = false; }
  }
</script>
<Modal title={t.wizard} eyebrow={t.setupEyebrow} {onclose} busy={saving}>
  <div class="modal-body">
    <div class="intro"><span class="setup-icon"><Icon name="network" size={27}/></span><p>{t.intro}</p></div>
    <ConnectionStatus state={connection}/>
    {#if !connection.bridgeOnline}
      <div class="install">
        <h3>{t.installTitle}</h3>
        <p>{t.install}</p>
        {#if pluginStatus}
          <p class="plugin-status" role="status">{t.pluginStatusLabel}: <strong>{pluginLabel}</strong> · {t.pluginVersion(pluginStatus.bundledVersion)}</p>
          <button class="primary" onclick={install} disabled={installing || checking || saving || !pluginStatus.resourcesAvailable}>
            {installing ? t.installing : t.installButton}
          </button>
        {/if}
        <p class="warning">{t.warning}</p>
      </div>
    {/if}
    {#if checked}<p class="helper" role="status">{t.tested} · {connection.bridgeOnline ? t.online : t.offline}</p>{/if}
    {#if pluginError}<div class="error-banner" role="alert">{pluginError}</div>{/if}
    {#if error}<div class="error-banner" role="alert">{error}</div>{/if}
  </div>
  <footer class="modal-footer">
    <button onclick={test} disabled={checking || saving || installing}><Icon name="refresh"/>{checking ? t.checking : t.test}</button>
    {#if !connection.bridgeOnline}<button onclick={() => finish('external-only')} disabled={checking || saving || installing}>{t.externalOnly}</button>{/if}
    <button class="primary" onclick={() => finish()} disabled={checking || saving || installing}>{saving ? t.saving : t.next}<span aria-hidden="true">→</span></button>
  </footer>
</Modal>
<style>
  .intro {display:flex;gap:16px;align-items:flex-start;margin-bottom:25px}.intro p {margin:0;line-height:1.7;color:var(--secondary);font-size:13px}.setup-icon {display:grid;place-items:center;background:var(--accent-soft);color:var(--teal);width:49px;height:49px;flex:none;border:1px solid var(--line);border-radius:var(--radius-md)}
  .install {border-top:1px solid var(--line);margin-top:24px;padding-top:20px}.install h3 {font-size:13px}.install p {font-size:12px;line-height:1.7;color:var(--secondary)}.install .warning {color:var(--orange);padding-left:12px;border-left:2px solid var(--orange);margin-top:18px}.install .plugin-status {color:var(--primary)}.install button {margin:6px 0 14px}
</style>
