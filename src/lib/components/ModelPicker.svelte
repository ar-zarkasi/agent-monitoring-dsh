<script lang="ts">
  import { onMount } from 'svelte';
  import type { SwitchOutcome } from '../types';
  import {
    errorCode, errorMessage, interruptChild, selectChildModel, switchExternalModel
  } from '../control-api';
  import { t } from '../i18n';
  import Modal from './Modal.svelte';

  let {
    childSessionId, runId = null, label = '', currentModel = null, onclose, onchanged
  }: {
    childSessionId: string;
    /* When set, the picker drives an external continuable run's graceful model
       switch (spec §10.4) instead of a DSH-native child's model selection. */
    runId?: string | null;
    label?: string;
    currentModel?: { provider: string; model: string; reasoningEffort?: string } | null;
    onclose?: () => void;
    onchanged?: (outcome?: SwitchOutcome) => void;
  } = $props();

  const external = $derived(runId !== null);

  /* The error surface is not generic (spec §12.2): each `SubagentErrorCode`
     carries its own treatment, because the code is what tells the user what
     to do next. */
  const treatments: Record<string, string> = {
    CONTINUATION_UNAVAILABLE: 'Try again — the child wasn’t in a state to accept this.',
    PERSISTENCE_UNCONFIRMED: 'Unconfirmed — reload before retrying.',
    NOT_RESUMABLE: 'This child can’t be resumed for a model change.',
    UNAUTHORIZED: 'This session no longer exists.',
    MODEL_ROUTE_NOT_ALLOWED: 'This model isn’t in the allowed list.',
    TARGET_NOT_FOUND: 'This run is no longer live, so its model can’t be switched.',
    RUN_NOT_FOUND: 'This run is no longer live, so its model can’t be switched.',
    CONTROL_UNAVAILABLE: 'The external run’s control service is unavailable.'
  };

  let provider = $state('');
  let model = $state('');
  let effort = $state('');
  let busy = $state(false);
  let error = $state('');
  let code = $state('');
  let rawError = $state('');
  let confirmInterrupt = $state(false);
  let interrupting = $state(false);
  let interruptError = $state('');
  let done = $state('');
  let outcome = $state<SwitchOutcome | null>(null);

  onMount(() => {
    provider = currentModel?.provider ?? '';
    model = currentModel?.model ?? '';
    effort = currentModel?.reasoningEffort ?? '';
  });

  async function apply() {
    if (!provider.trim()) { error = 'Provider is required.'; code = ''; rawError = ''; return; }
    busy = true; error = ''; code = ''; rawError = ''; done = ''; outcome = null;
    try {
      if (external) {
        /* The provider's own terminal outcome is shown verbatim: `switched`,
           `hard-stopped` and `failed` each carry a different truth, and the
           hard-stop note names a real cost. */
        const result = await switchExternalModel(runId!, provider.trim(), model.trim());
        outcome = result;
        onchanged?.(result);
      } else {
        const selected = await selectChildModel(childSessionId, provider.trim(), model.trim(), effort.trim() || undefined);
        done = `Model set to ${selected.provider}${selected.model ? `/${selected.model}` : ''}.`;
        onchanged?.();
      }
    } catch (cause) {
      code = errorCode(cause);
      rawError = errorMessage(cause);
      error = treatments[code] ?? rawError;
    } finally {
      busy = false;
    }
  }

  async function interrupt() {
    interrupting = true; interruptError = '';
    try {
      await interruptChild(childSessionId);
      confirmInterrupt = false;
      done = 'Interrupt sent to the child session.';
      onchanged?.();
    } catch (cause) {
      const interruptCode = errorCode(cause);
      interruptError = treatments[interruptCode] ?? errorMessage(cause);
    } finally {
      interrupting = false;
    }
  }
</script>

<Modal title={external ? t.switchModel : 'Change model'} eyebrow={external ? 'EXTERNAL' : 'SUBAGENT'} {onclose} busy={busy || interrupting}>
  <div class="modal-body">
    <p class="target">
      {#if label}<b>{label}</b>{/if}
      <span class="mono">{external ? runId : childSessionId}</span>
    </p>
    {#if currentModel}
      <p class="helper">Currently running on <span class="mono">{currentModel.provider}{currentModel.model ? `/${currentModel.model}` : ''}</span></p>
    {/if}
    {#if external}<p class="helper">{t.switchGrace}</p>{/if}

    <div class="fields">
      <label for="picker-provider">Provider<input id="picker-provider" type="text" bind:value={provider} placeholder="anthropic"/></label>
      <label for="picker-model">Model<input id="picker-model" type="text" bind:value={model} placeholder="model id"/></label>
      {#if !external}<label for="picker-effort">Reasoning effort<input id="picker-effort" type="text" bind:value={effort} placeholder="optional"/></label>{/if}
    </div>

    {#if error}
      <p class="row-error" role="alert">
        {#if code}<b>{code}</b> — {error}{:else}{error}{/if}
      </p>
      {#if code === 'MODEL_ROUTE_NOT_ALLOWED'}
        <p class="helper">Allowed routes live in DSH’s own Subagent model-selection settings.</p>
      {/if}
      {#if code && !(code in treatments)}
        <p class="raw-error mono">{rawError}</p>
      {/if}
    {/if}
    {#if done}<p class="notice" role="status">{done}</p>{/if}
    {#if outcome}
      <div class="outcome-box" role="status" aria-live="polite">
        <p class="outcome-line"><b class="mono">{outcome.outcome}</b></p>
        {#if outcome.detail}<p class="outcome-detail">{outcome.detail}</p>{/if}
      </div>
    {/if}

    <div class="row actions">
      <button class="primary" type="button" onclick={apply} disabled={busy || interrupting}>{busy ? (external ? t.switchRunning : 'Applying...') : (external ? t.switchModel : 'Apply model')}</button>
      {#if !external}
        {#if confirmInterrupt}
          <button class="danger" type="button" onclick={interrupt} disabled={interrupting}>{interrupting ? 'Interrupting...' : 'Confirm interrupt'}</button>
          <button type="button" onclick={() => confirmInterrupt = false} disabled={interrupting}>Keep running</button>
        {:else}
          <button class="danger-outline" type="button" onclick={() => confirmInterrupt = true} disabled={busy || interrupting}>Interrupt</button>
        {/if}
      {/if}
    </div>
    {#if confirmInterrupt}<p class="helper">Interrupting aborts the child’s current turn. It cannot be resumed afterwards.</p>{/if}
    {#if interruptError}<p class="row-error" role="alert">{interruptError}</p>{/if}
  </div>
  <footer class="modal-footer">
    <button type="button" onclick={() => onclose?.()}>Close</button>
  </footer>
</Modal>

<style>
  .target {margin:0 0 6px;display:flex;flex-direction:column;gap:4px;font-size:12px}
  .target .mono {font-size:10px;color:var(--muted);overflow-wrap:anywhere}
  .fields {display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin-top:16px}
  .fields label {font-size:11px;font-weight:550;display:grid;gap:6px}
  .fields input {background:var(--bg);border:1px solid var(--edge);color:var(--ink);padding:9px 10px;border-radius:var(--radius-sm);width:100%;font:inherit}
  .actions {margin-top:18px;flex-wrap:wrap}
  button.danger {background:var(--red);border-color:var(--red);color:#191c1e;font-weight:600}
  button.danger-outline {border-color:color-mix(in srgb,var(--red) 45%,var(--edge));color:var(--red)}
  .row-error {margin:16px 0 0;font-size:11px;color:var(--red);line-height:1.7;overflow-wrap:anywhere}
  .row-error b {font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .raw-error {margin:8px 0 0;font-size:10px;color:var(--muted);overflow-wrap:anywhere}
  .notice {margin:16px 0 0;font-size:11px;color:var(--teal)}
  .outcome-box {margin:16px 0 0;padding:11px 12px;background:var(--raised);border-radius:var(--radius-sm)}
  .outcome-line {margin:0;font-size:11px;color:var(--ink)}.outcome-line b {font-weight:600}
  .outcome-detail {margin:6px 0 0;font-size:11px;line-height:1.7;color:var(--secondary);overflow-wrap:anywhere}
</style>
