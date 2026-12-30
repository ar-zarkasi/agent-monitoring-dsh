<script lang="ts">
  import { onMount } from 'svelte';
  import type { Settings, Snapshot, WizardState, Status } from '$lib/types';
  import { browserDemo, getSettings, getSnapshot, getWizardState, toggleDemo } from '$lib/api';
  import type { ControlStatus } from '$lib/types';
  import { getControlStatus, listExternalContinuable } from '$lib/control-api';
  import { t, lang } from '$lib/i18n';
  import Graph from '$lib/components/Graph.svelte';
  import WorkingList from '$lib/components/WorkingList.svelte';
  import NodeDetail from '$lib/components/NodeDetail.svelte';
  import SettingsModal from '$lib/components/SettingsModal.svelte';
  import DefinitionsPanel from '$lib/components/DefinitionsPanel.svelte';
  import Wizard from '$lib/components/Wizard.svelte';
  import Icon from '$lib/components/Icon.svelte';
  import '$lib/theme.css';

  let settings = $state<Settings | null>(null), snapshot = $state<Snapshot | null>(null), wizardState = $state<WizardState | null>(null);
  let selectedNodeId = $state('lead'), now = $state(Date.now()), error = $state(''), setupError = $state('');
  let showSettings = $state(false), showWizard = $state(false), refreshing = $state(false), systemDark = $state(true);
  let control = $state<ControlStatus | null>(null), showDefinitions = $state(false);
  let continuable = $state<string[]>([]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let mounted = false, requestVersion = 0, initializing = false;
  let visible = $derived.by(() => {
    if (!snapshot) return null;
    const nodes = snapshot.nodes.filter(node => node.kind === 'lead' || !settings?.hiddenLanes.includes(node.id));
    const ids = new Set(nodes.map(node => node.id));
    const summary = { active: 0, idle: 0, error: 0, offline: 0, total: nodes.length };
    for (const node of nodes) summary[node.status]++;
    return { ...snapshot, nodes, summary, activeItems: snapshot.activeItems.filter(item => ids.has(item.nodeId)) };
  });
  let selectedNode = $derived(visible?.nodes.find(node => node.id === selectedNodeId) ?? visible?.nodes.find(node => node.id === 'lead') ?? visible?.nodes.find(node => node.status === 'active') ?? visible?.nodes[0]);
  const statuses: Status[] = ['active', 'error', 'idle'];
  $effect(() => {
    const preference = settings?.theme ?? 'dark';
    document.documentElement.dataset.theme = preference === 'system' ? systemDark ? 'dark' : 'light' : preference;
  });
  async function poll() {
    if (!mounted) return;
    clearTimeout(timer);
    const version = ++requestVersion;
    refreshing = true;
    try {
      const next = await getSnapshot();
      if (!mounted || version !== requestVersion) return;
      snapshot = next; error = '';
    } catch (cause) {
      if (mounted && version === requestVersion) error = String(cause);
    } finally {
      if (mounted && version === requestVersion) {
        refreshing = false;
        timer = setTimeout(poll, settings?.refreshIntervalMs ?? 1500);
      }
    }
  }
  async function initialize() {
    if (initializing) return;
    initializing = true; setupError = '';
    const results = await Promise.allSettled([getSettings(), getWizardState()]);
    if (!mounted) return;
    const [configuration, wizard] = results;
    if (configuration.status === 'fulfilled') settings = configuration.value;
    if (wizard.status === 'fulfilled') {
      wizardState = wizard.value; showWizard = !wizard.value.hasCompletedWizard;
    }
    setupError = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => String(result.reason)).join(' · ');
    initializing = false;
    void poll();
  }
  function retry() { if (setupError || !settings) void initialize(); else void poll(); }
  function saved(next: Settings) { settings = next; showSettings = false; void poll(); }
  async function openWizard() {
    wizardState = await getWizardState(); showSettings = false; showWizard = true;
  }
  function completed(next: Settings) {
    settings = next; showWizard = false;
    if (wizardState) wizardState = { ...wizardState, hasCompletedWizard: true };
    void poll();
  }
  function demoToggle() { toggleDemo(); void poll(); void loadControl(); }
  /* The control plane answers rarely (spec §12.3): poll it once instead of on
     every snapshot tick, and re-read it when a control surface is opened. */
  async function loadControl() {
    try { control = await getControlStatus(); }
    catch (cause) { control = { available: false, reason: String(cause) }; }
  }
  /* The continuable external runs are a live list owned by the bridge, not a
     snapshot field (spec §10.4). It is refreshed on the same slow cadence as
     the control status, because the control plane answers rarely (§12.3). */
  async function loadContinuable() {
    try { continuable = await listExternalContinuable(); }
    catch { continuable = []; }
  }
  function openDefinitions() {
    showSettings = false;
    showDefinitions = true;
    void loadControl();
  }
  onMount(() => {
    mounted = true;
    document.documentElement.lang = lang;
    const media = matchMedia('(prefers-color-scheme: dark)');
    systemDark = media.matches;
    const change = () => { systemDark = media.matches; };
    media.addEventListener('change', change);
    void poll(); void initialize(); void loadControl(); void loadContinuable();
    const ticker = setInterval(() => { now = Date.now(); }, 1000);
    return () => { mounted = false; requestVersion++; clearTimeout(timer); clearInterval(ticker); media.removeEventListener('change', change); };
  });
</script>
<svelte:head><title>Agent Monitoring</title><meta name="description" content="A local view of your DSH and external agent activity."/></svelte:head>
<div class="app-shell">
  <header class="topbar enter">
    <div class="brand-icon"><Icon name="activity" size={24}/></div>
    <div class="brand"><h1>Agent Monitoring</h1><p>{t.subtitle}</p></div>
    <div class="topbar-actions">
      {#if browserDemo}<span class="demo-label">{t.demoMode}</span>{/if}
      {#if snapshot}<span class="status-pill {snapshot.dsh.online ? 'active' : 'offline'}"><i class="dot {snapshot.dsh.online ? 'active' : 'offline'}"></i>DSH {snapshot.dsh.online ? t.online : t.offline}</span>{/if}
      <span class="divider"></span>
      <button class="icon-button" aria-label={t.settings} title={t.settings} onclick={() => showSettings = true} disabled={!settings}><Icon name="settings"/></button>
    </div>
  </header>
  <main>
    <div class="overview-bar enter" style:--enter-delay="40ms">
      <div class="row summary">
        <span class="eyebrow">{t.overview}</span>
        {#each statuses as status}<span class="summary-chip"><i class="dot {status}"></i><b>{visible?.summary[status] ?? '—'}</b>{t[status]}</span>{/each}
        {#if visible?.summary.offline}<span class="summary-chip"><i class="dot offline"></i><b>{visible.summary.offline}</b>{t.offline}</span>{/if}
      </div>
      <div class="row freshness"><span class={["refresh-dot", { refreshing }]}></span>{snapshot ? t.updated(`${Math.max(0,Math.floor((now - snapshot.generatedAt)/1000))}s`) : t.loading}<button class="icon-button" aria-label={t.refresh} title={t.refresh} onclick={retry} disabled={refreshing}><Icon name="refresh" size={14}/></button></div>
    </div>
    {#if error || setupError}<div class="error-banner" role="alert"><span><b>{t.failure}</b><br/>{error || setupError}{#if snapshot}<small class="stale">{t.stale}</small>{/if}</span><button onclick={retry}>{t.retry}</button></div>{/if}
    {#if visible}
      <div class="workspace enter" style:--enter-delay="80ms">
        <div class="activity-column">
          <Graph snapshot={visible} {now} selected={selectedNode?.id ?? ''} select={(id) => selectedNodeId = id}/>
          <WorkingList snapshot={visible} {now} selected={selectedNode?.id ?? ''} select={(id) => selectedNodeId = id}/>
          <div class="workspace-footer"><span>{t.localFooter}</span>{#if browserDemo}<button class="text-button" onclick={demoToggle}>{t.demo}<Icon name="refresh" size={12}/></button>{/if}</div>
        </div>
        {#if selectedNode}{#key selectedNode.id}<NodeDetail node={selectedNode} {now} {control} {continuable} onrefresh={() => { void loadContinuable(); void poll(); }}/>{/key}{/if}
      </div>
    {:else}
      <div class="skeleton-layout" aria-busy="true" aria-label={t.loading}><div class="card skeleton"><div></div><div></div><div></div></div><div class="card skeleton inspector-skeleton"><div></div><div></div><div></div></div></div>
    {/if}
  </main>
</div>
{#if showSettings && settings}<SettingsModal {settings} nodes={snapshot?.nodes ?? []} {control} onclose={() => showSettings = false} onsaved={saved} onwizard={openWizard} ondefinitions={openDefinitions}/>{/if}
{#if showDefinitions}<DefinitionsPanel onclose={() => showDefinitions = false}/>{/if}
{#if showWizard && wizardState}<Wizard initial={wizardState} oncomplete={completed} onclose={wizardState.hasCompletedWizard ? () => showWizard = false : undefined}/>{/if}
<style>
  .app-shell {height:100dvh;display:flex;flex-direction:column;background:var(--bg)}
  .topbar {display:flex;align-items:center;gap:13px;padding:20px var(--gutter);border-bottom:1px solid var(--line);flex:none;background:var(--panel-solid)}.brand-icon {height:42px;width:42px;display:grid;place-items:center;background:color-mix(in srgb,var(--orange) 8%,var(--panel-solid));border:1px solid var(--edge);border-radius:var(--radius-md);color:var(--orange)}h1 {font-size:19px;font-weight:650;letter-spacing:-.5px}.brand p {font-size:11px;color:var(--secondary);margin:3px 0 0}.topbar-actions {margin-left:auto;display:flex;gap:16px;align-items:center}.divider {height:22px;width:1px;background:var(--edge)}.demo-label {font-size:9px;color:var(--muted);letter-spacing:1.3px;text-transform:uppercase}
  main {overflow:auto;flex:1;padding:0 var(--gutter) 24px}.overview-bar {display:flex;align-items:center;justify-content:space-between;gap:16px;padding:20px 0;max-width:1920px;margin-inline:auto}.summary {flex-wrap:wrap;gap:10px}.summary>.eyebrow {margin-right:12px}.summary-chip {display:flex;align-items:center;gap:7px;font-size:11px;color:var(--secondary);padding:4px 9px;border:1px solid var(--line);border-radius:var(--radius-sm)}.summary-chip b {color:var(--ink);font-weight:650;font-variant-numeric:tabular-nums}.freshness {font-size:10px;color:var(--muted);white-space:nowrap}.freshness button {background:none;border-color:transparent;height:32px;width:32px;padding:4px}.refresh-dot {width:4px;height:4px;border-radius:50%;background:var(--muted)}.refresh-dot.refreshing {background:var(--teal)}
  .workspace {display:grid;grid-template-columns:minmax(0,1fr) 330px;gap:var(--space-5);align-items:start;max-width:1920px;margin:auto}.activity-column {display:grid;gap:var(--space-5);min-width:0}.workspace-footer {display:flex;align-items:center;justify-content:space-between;gap:15px;font-size:10px;color:var(--muted);padding:0}.workspace-footer button {font-size:10px;padding:3px}.error-banner {margin-bottom:18px}.stale {display:block;margin-top:4px}
  .skeleton-layout {display:grid;grid-template-columns:minmax(0,1fr) 330px;gap:20px}.skeleton {height:560px;padding:30px}.skeleton>div {height:70px;margin-bottom:30px;border-radius:12px;background:var(--raised);animation:pulse 1.8s infinite alternate}.skeleton>div:first-child {width:45%;height:20px}.skeleton>div:nth-child(2) {margin:90px auto;width:50%}
  @media(min-width:1700px){.workspace {grid-template-columns:minmax(0,1fr) 370px}}
  @media(max-width:1100px){.workspace {grid-template-columns:minmax(0,1fr)}.skeleton-layout {grid-template-columns:1fr}.inspector-skeleton {display:none}}
  @media(max-width:650px){.app-shell {--gutter:16px}.topbar {padding:16px var(--gutter);gap:10px}.brand-icon {width:36px;height:36px}h1 {font-size:16px}.topbar-actions {gap:10px}.demo-label,.divider {display:none}main {padding:0 var(--gutter) 20px}.overview-bar {flex-wrap:wrap;gap:7px;padding:15px 0}.summary>.eyebrow {width:100%}.summary {gap:7px}.freshness {margin-left:auto}.workspace-footer {flex-wrap:wrap}.topbar .status-pill {font-size:9px}.brand p {max-width:150px;font-size:10px}}
  @media(max-width:400px){.brand-icon {display:none}}
</style>
