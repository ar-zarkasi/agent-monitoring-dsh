<script lang="ts">
  import type { WizardState } from '../types';
  import { t, duration } from '../i18n';
  let { state, path }: { state: WizardState | null; path?: string } = $props();
</script>
<div class="connection-status">
  <div class="row connection-title"><b>{t.connection}</b><span class="status-pill push {state?.bridgeOnline ? 'active' : 'offline'}"><i class="dot {state?.bridgeOnline ? 'active' : 'offline'}"></i>{state ? state.bridgeOnline ? t.online : t.offline : t.unknown}</span></div>
  <dl>
    <div><dt>DSH Desktop</dt><dd>{state ? state.dshProcessRunning ? `PID ${state.dshPid ?? '—'}` : t.offline : '—'}</dd></div>
    <div><dt>{t.file}</dt><dd>{state ? state.bridgeFileExists ? t.detected : t.missing : '—'}</dd></div>
    <div class="path"><dt>{t.path}</dt><dd><code>{state?.bridgeStateFile || path || '—'}</code></dd></div>
    <div><dt>{t.heartbeat}</dt><dd>{duration(state?.heartbeatAgeMs ?? null)}</dd></div>
    <div><dt>{t.version}</dt><dd>{state?.dshVersion ?? '—'}</dd></div>
    <div><dt>{t.lanes}</dt><dd>{state?.lanesVisible ?? '—'}</dd></div>
  </dl>
</div>
<style>
  .connection-title {margin-bottom:14px}.connection-title b {font-size:13px}
  dl {display:grid;grid-template-columns:1fr 1fr;gap:13px 24px;margin:0}
  dt {font-size:11px;color:var(--secondary);margin-bottom:4px}dd {margin:0;font-size:12px;overflow-wrap:anywhere}.path {grid-column:1/-1}code {color:var(--secondary)}
</style>
