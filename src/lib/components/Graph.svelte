<script lang="ts">
  import type { Snapshot, Kind } from '../types';
  import { t, duration } from '../i18n';
  import Icon from './Icon.svelte';
  let {snapshot,now,selected,select}:{snapshot:Snapshot;now:number;selected:string;select:(id:string)=>void}=$props();
  let visibility=$state<DocumentVisibilityState>('visible');
  const marks:Record<Kind,string>={lead:'L',claude:'Cl',codex:'Cx',specialist:'<>',generic:'S',fork:'F'};
  // Two balanced arcs leave the centre clear; grow vertically to preserve lane spacing.
  function layout(count:number) {
    const rightCount=Math.ceil(count/2);
    const height=Math.max(330,(rightCount-1)*78+104);
    const points=Array.from({length:count},(_,i)=>{
      const right=i<rightCount;
      const sideCount=right?rightCount:count-rightCount;
      const index=right?i:count-i-1;
      const fraction=sideCount===1?.5:index/(sideCount-1);
      return {x:500+(right?1:-1)*(310+32*Math.sin(Math.PI*fraction)),y:52+fraction*(height-104)};
    });
    return {height,points};
  }
  let lead=$derived(snapshot.nodes.find(node => node.id === 'lead'));
  let leadStatus=$derived(lead?.status ?? 'offline');
  let leadCount=$derived(lead?.activeCount ?? 0);
  let leadStartedAt=$derived(snapshot.activeItems.find(item => item.nodeId === 'lead' && item.kind === 'lead')?.startedAt
    ?? lead?.sessions?.reduce<number | null>((latest, session) =>
      session.status === 'running' && session.startedAt != null
        ? Math.max(latest ?? session.startedAt, session.startedAt) : latest, null));
  let leadSubtitle=$derived(t.hubLead[leadStatus]
    + (leadStatus === 'active' && leadStartedAt != null ? ` · ${duration(now-leadStartedAt)}` : ''));
  let lanes=$derived(snapshot.nodes.filter(node => node.id !== 'lead'));
  let graph=$derived(layout(lanes.length));
  let graphNodes=$derived(lanes.map((node, i) => {
    const item = snapshot.activeItems.find(a => a.nodeId === node.id);
    const label = item?.kind === 'process' && !node.activeRuns.length ? t.external : node.status === 'active' ? t.running : t[node.status];
    return { node, point: graph.points[i], item, label };
  }));
</script>
<svelte:document bind:visibilityState={visibility}/>
<section class="card">
  <div class="row heading"><Icon name="network"/><h2>{t.network}</h2><small>{snapshot.nodes.length}</small></div>
  <div class={["map", { 'motion-paused': visibility==='hidden' }]} style:--height="{graph.height}px">
    <svg viewBox="0 0 1000 {graph.height}" preserveAspectRatio="none" aria-hidden="true">
      <!-- Stable IDs preserve animation timelines across polling and reordering. -->
      {#each graphNodes as {node,point:{x,y}} (node.id)}
        <path class={node.status} d="M500 {graph.height/2} C{500+(x-500)*.58} {graph.height/2} {500+(x-500)*.55} {y} {x} {y}"/>
      {/each}
    </svg>
    <button type="button" class="hub row {leadStatus}" aria-pressed={selected==='lead'}
      aria-label="Agentic Code, {lead?.name ?? t.lead}, {t.hubLead[leadStatus]}, {leadCount} {t.active}" onclick={()=>select('lead')}>
      <span class="hub-icon"><Icon name="activity" size={26}/></span>
      <span class="hub-copy"><b>Agentic Code</b><small>{leadSubtitle}</small></span>
      {#if leadStatus==='active' || leadCount || leadStatus==='error'}<strong>{leadCount || (leadStatus==='error' ? '!' : 0)}</strong>{/if}
    </button>
    {#each graphNodes as { node, point, item, label } (node.id)}
      <button type="button" class="node {node.status}" aria-pressed={node.id===selected} aria-label="{node.name}, {label}, {node.activeCount} {t.active}" title={node.name}
        style:left="{point.x/10}%" style:top="{point.y/graph.height*100}%" onclick={()=>select(node.id)}>
        <span class="mark {node.kind}">{marks[node.kind]}</span>
        <span class="caption"><b>{node.name}</b><small>{label}{#if item && node.status==='active'} · {duration(now-item.startedAt)}{/if}</small></span>
        {#if node.activeCount || node.status==='error'}<strong>{node.activeCount || '!'}</strong>{/if}
      </button>
    {/each}
  </div>
  <div class="row legend">
    {#each ['active','error','idle','offline'] as const as status}
      <span class="row"><i class="dot {status}"></i>{t[status]}</span>
    {/each}
  </div>
</section>
<style>
  section {container-type:inline-size}
  .heading {border-bottom:1px solid var(--line)}
  .map {position:relative;height:var(--height)}
  svg {position:absolute;width:100%;height:100%;inset:0;fill:none;stroke:var(--edge);stroke-width:1.4}
  path.active {stroke:var(--teal);stroke-width:2;stroke-linecap:round;stroke-dasharray:7 7;filter:drop-shadow(0 0 3px color-mix(in srgb,var(--teal) 40%,transparent));animation:edge-flow var(--motion-flow) linear infinite}
  @keyframes edge-flow {from {stroke-dashoffset:0} to {stroke-dashoffset:-28}}
  path.error {stroke:var(--red);opacity:.65}
  path.offline {stroke-dasharray:3 6;opacity:.6}
  .node,.hub {position:absolute;translate:-50% -50%;border-radius:var(--radius-md);background:var(--raised);border:1px solid var(--edge);text-align:left}
  .hub {left:50%;top:50%;width:240px;max-width:100%;gap:10px;padding:12px 14px;color:var(--muted);box-shadow:var(--shadow-panel);overflow:visible}
  .hub-icon {display:flex;flex:none}
  .hub-copy {min-width:0;flex:1}
  .hub b {color:var(--ink);font-size:20px;line-height:1.25;font-weight:650;letter-spacing:-.4px}
  .hub small {margin-top:4px;line-height:1.4;white-space:normal;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
  .hub.active .hub-icon {color:var(--teal)}
  .hub.error .hub-icon {color:var(--red)}
  .hub.offline b,.hub.offline small {color:var(--muted)}
  .node {display:flex;justify-content:flex-start;gap:9px;align-items:center;width:min(25%,204px);padding:8px 10px;height:58px;color:var(--secondary)}
  .node:hover:not(:disabled),.hub:hover:not(:disabled) {border-color:var(--muted);color:var(--ink)}
  .node[aria-pressed=true],.hub[aria-pressed=true] {outline:2px solid var(--orange);outline-offset:3px;color:var(--ink)}
  .node:focus-visible,.hub:focus-visible {outline:3px solid var(--teal);outline-offset:4px}
  .mark {display:grid;place-items:center;flex:none;width:30px;height:30px;border-radius:var(--radius-sm);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;font-weight:650;color:var(--secondary);background:color-mix(in srgb,currentColor 8%,transparent)}
  .claude,.lead {color:var(--orange)}.specialist,.codex {color:var(--teal)}
  .idle .mark,.offline .mark {color:var(--muted)}
  .caption {min-width:0}
  b {font-size:12px;font-weight:600}small {font-size:10px}b,small {display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .caption small {margin-top:2px}
  .node.active,.hub.active {color:var(--ink);border-color:color-mix(in srgb,var(--teal) 65%,var(--edge));background:var(--raised)}
  /* Fade a prepainted border/shadow, leaving node transforms and badge overflow free. */
  .node.active::after,.hub.active::after {content:"";position:absolute;inset:-1px;border-radius:inherit;border:1px solid var(--teal);box-shadow:0 0 0 1px color-mix(in srgb,var(--teal) 16%,transparent),0 0 14px color-mix(in srgb,var(--teal) 28%,transparent);pointer-events:none;opacity:.35;animation:node-breathe var(--motion-breathe) var(--ease-breathe) infinite}
  @keyframes node-breathe {0%,100% {opacity:.25} 50% {opacity:.9}}
  .map.motion-paused path.active,.map.motion-paused .node.active::after,.map.motion-paused .hub.active::after {animation-play-state:paused}
  .active small {color:var(--teal)}
  .node.offline,.hub.offline {border-style:dashed;color:var(--muted)}
  .node.error,.hub.error {border-color:var(--red)}
  .error small {color:var(--red)}
  strong {position:absolute;z-index:1;right:8px;top:-9px;font-size:10px;min-width:18px;line-height:18px;text-align:center;border-radius:var(--radius-sm);background:var(--teal);color:var(--panel-solid);font-variant-numeric:tabular-nums}
  .error strong {background:var(--red)}
  .legend {justify-content:center;gap:20px;color:var(--secondary);padding:14px 16px;border-top:1px solid var(--line);font-size:11px;flex-wrap:wrap}
  @media(hover:hover) and (pointer:fine) {.node:hover:not(:disabled),.hub:hover:not(:disabled) {transform:translateY(-2px)}}
  .node:active:not(:disabled),.hub:active:not(:disabled) {transform:translateY(1px) scale(.985)}
  @media(prefers-reduced-motion:reduce) {.node:hover:not(:disabled),.node:active:not(:disabled),.hub:hover:not(:disabled),.hub:active:not(:disabled) {transform:none}}
  @container (max-width:740px) {
    .map {height:auto;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(175px,100%),1fr));gap:16px;padding:20px 16px}
    svg {display:none}
    .hub,.node {position:relative;inset:auto!important;translate:none;width:auto}
    .hub {grid-column:1/-1;justify-self:center;width:240px;margin-bottom:4px}
  }
</style>
