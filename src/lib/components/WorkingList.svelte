<script lang="ts">
  import type { Snapshot } from '../types';
  import { t, duration, model } from '../i18n';
  import Icon from './Icon.svelte';
  let {snapshot,now,selected,select}:{snapshot:Snapshot;now:number;selected:string;select:(id:string)=>void}=$props();
  const short=(id:string)=>id.length>12?id.slice(0,12)+'…':id;
</script>
<section class="card">
  <div class="row heading"><Icon name="activity"/><h2>{t.working}</h2><small>{snapshot.activeItems.length}</small>
    <small class="push">{snapshot.summary.idle} {t.idle} · {snapshot.summary.error} {t.error} · {snapshot.summary.offline} {t.offline}</small>
  </div>
  {#each snapshot.activeItems as a (a.id)}
    <button class="working-row" aria-pressed={selected===a.nodeId} onclick={()=>select(a.nodeId)}>
      <span class="row"><i class="dot active"></i><b>{a.nodeName}</b><span class="chip">{t[a.kind]}</span></span>
      <span>{a.title || '—'}<small>{model(a.model)}</small></span>
      <span>{#if a.sessionId}<small title={a.sessionId}>{short(a.sessionId)}</small>{/if}
        {#if a.runId}<small title={a.runId}>{short(a.runId)}</small>{/if}
        {#if a.pid}<small>PID {a.pid}</small>{/if}</span>
      <time>{duration(now-a.startedAt)}</time>
    </button>
  {:else}<p>{t.empty}</p>{/each}
</section>
<style>
  section {container-type:inline-size;overflow:hidden}
  button {display:grid;grid-template-columns:1fr 1.4fr .6fr 88px;width:100%;align-items:center;gap:16px;padding:16px 20px;text-align:left;background:none;border:0;border-top:1px solid var(--line);border-radius:0;overflow-wrap:anywhere;outline-offset:-3px}
  button:hover:not(:disabled),button[aria-pressed=true] {background:var(--raised)}
  button[aria-pressed=true] {box-shadow:inset 3px 0 var(--orange);background:var(--accent-soft)}
  b {font-size:12px;font-weight:600} button>span:nth-child(2) {font-size:12px} time {font-size:11px;text-align:right;color:var(--teal)} small {display:block;margin-top:3px;font-size:10px}button>span:nth-child(3) {font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}
  p {padding:0 20px 14px}
  @media(hover:hover) and (pointer:fine) {button:hover:not(:disabled) {transform:translateY(-1px)}}
  button:active:not(:disabled) {transform:translateY(1px);background:var(--accent-soft)}
  @media(prefers-reduced-motion:reduce) {button:hover:not(:disabled),button:active:not(:disabled) {transform:none}}
  @container (max-width:700px) {button {grid-template-columns:1fr auto} button span:nth-child(2){grid-row:2} time {grid-area:1/2} .heading {flex-wrap:wrap}}
</style>
