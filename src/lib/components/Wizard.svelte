<script lang="ts">
  import type { Settings, WizardState } from '../types';
  import { completeWizard, getWizardState } from '../api';
  import { t } from '../i18n';
  import Modal from './Modal.svelte';
  import Icon from './Icon.svelte';
  import ConnectionStatus from './ConnectionStatus.svelte';
  let { initial, oncomplete, onclose }: { initial: WizardState; oncomplete: (settings: Settings) => void; onclose?: () => void } = $props();
  let checkedState = $state<WizardState | null>(null), error = $state(''), checking = $state(false), saving = $state(false), checked = $state(false);
  let connection = $derived(checkedState ?? initial);
  async function test() {
    checking = true; error = ''; checked = false;
    try { checkedState = await getWizardState(); checked = true; }
    catch (cause) { error = String(cause); }
    finally { checking = false; }
  }
  async function finish() {
    saving = true; error = '';
    try { oncomplete(await completeWizard(connection.bridgeOnline ? 'connected' : 'external-only')); }
    catch (cause) { error = String(cause); }
    finally { saving = false; }
  }
</script>
<Modal title={t.wizard} eyebrow={t.setupEyebrow} {onclose} busy={saving}>
  <div class="modal-body">
    <div class="intro"><span class="setup-icon"><Icon name="network" size={27}/></span><p>{t.intro}</p></div>
    <ConnectionStatus state={connection}/>
    {#if !connection.bridgeOnline}
      <div class="install"><h3>{t.installTitle}</h3><p>{t.install}</p><p class="warning">{t.warning}</p></div>
    {/if}
    {#if checked}<p class="helper" role="status">{t.tested} · {connection.bridgeOnline ? t.online : t.offline}</p>{/if}
    {#if error}<div class="error-banner" role="alert">{error}</div>{/if}
  </div>
  <footer class="modal-footer"><button onclick={test} disabled={checking || saving}><Icon name="refresh"/>{checking ? t.checking : t.test}</button><button class="primary" onclick={finish} disabled={checking || saving}>{saving ? t.saving : t.next}<span aria-hidden="true">→</span></button></footer>
</Modal>
<style>
  .intro {display:flex;gap:16px;align-items:flex-start;margin-bottom:25px}.intro p {margin:0;line-height:1.7;color:var(--secondary);font-size:13px}.setup-icon {display:grid;place-items:center;background:var(--accent-soft);color:var(--teal);width:49px;height:49px;flex:none;border:1px solid var(--line);border-radius:var(--radius-md)}
  .install {border-top:1px solid var(--line);margin-top:24px;padding-top:20px}.install h3 {font-size:13px}.install p {font-size:12px;line-height:1.7;color:var(--secondary)}.install .warning {color:var(--orange);padding-left:12px;border-left:2px solid var(--orange);margin-top:18px}
</style>
