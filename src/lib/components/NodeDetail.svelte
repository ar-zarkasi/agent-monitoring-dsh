<script lang="ts">
  import type { ControlStatus, Node, Run, SwitchOutcome } from '../types';
  import { t, date, duration, model } from '../i18n';
  import Icon from './Icon.svelte';
  import ModelPicker from './ModelPicker.svelte';
  let {
    node, now, control = null, continuable = [], onrefresh
  }: {
    node: Node; now: number; control?: ControlStatus | null;
    /* Live run ids owned by the two continuable external providers (spec
       §10.4). Only those runs can be switched; the one-shot `claude`/`codex`
       lanes keep the ordinary lane kind. */
    continuable?: string[];
    onrefresh?: () => void;
  } = $props();
  const value = (v: string | number | null | undefined) => v == null || v === '' ? '—' : String(v);
  const elapsed = (started: number | null, ms: number | null, active: boolean) => duration(active && started != null ? now - started : ms);
  let history = $derived(node.recentRuns.filter(run => run.outcome !== 'running'));
  let continuableIds = $derived(new Set(continuable));
  /* Model switching is only offered when the control plane answers (spec §12.3);
     otherwise the action stays visible but disabled, with the reason. */
  let controlAvailable = $derived(control?.available === true);
  let picker = $state<{ childSessionId: string; runId: string | null; label: string; model: { provider: string; model: string; reasoningEffort?: string } | null } | null>(null);
  /* The switch outcome is kept per run and shown verbatim next to the run it
     belongs to (spec §10.4/§10.5): a graceful stop is not the same thing as a
     clean switch, and the difference must stay visible. */
  let outcomes = $state<Record<string, SwitchOutcome>>({});
  function switched(runId: string, outcome?: SwitchOutcome) {
    if (!outcome) return;
    outcomes = { ...outcomes, [runId]: outcome };
    onrefresh?.();
  }
</script>
{#snippet field(label: string, val: string | number | null | undefined, mono = false)}
  <div><dt>{label}</dt><dd class={{ mono }}>{value(val)}</dd></div>
{/snippet}
{#snippet runRecord(run: Run, active: boolean)}
  <article class="record">
    <div class="record-title row"><h4>{run.taskTitle || '—'}</h4><span class="outcome {run.outcome ?? ''}">{run.outcome ? t.outcomes[run.outcome] : '—'}</span></div>
            <p class="model mono">{model(run.model)}</p>
            {#if active && controlAvailable && continuableIds.has(run.runId)}
              <div class="control-actions">
                <button type="button" onclick={() => picker = { childSessionId: run.sessionId, runId: run.runId, label: run.taskTitle || run.runId, model: run.model }}>{t.switchModel}</button>
              </div>
              {#if outcomes[run.runId]}
                <div class="switch-outcome" role="status">
                  <span class="mono outcome-name">{outcomes[run.runId].outcome}</span>
                  {#if outcomes[run.runId].detail}<span class="outcome-detail">{outcomes[run.runId].detail}</span>{/if}
                </div>
              {/if}
            {:else if active && controlAvailable}
              <div class="control-actions">
                <button type="button" onclick={() => picker = { childSessionId: run.sessionId, runId: null, label: run.taskTitle || run.runId, model: run.model }}>Change model</button>
              </div>
            {/if}
            <dl>
      {@render field('Run ID', run.runId, true)}
      {@render field(t.session, run.sessionId, true)}
      {#if active}
        {@render field(t.parent, run.parentSessionId, true)}
        {@render field(t.provider, run.provider)}
        {@render field(t.tool, run.tool, true)}
        {@render field(t.local, run.local ? t.yes : t.no)}
        {@render field(t.start, date(run.startedAt))}
      {:else}{@render field(t.end, date(run.endedAt))}{/if}
      {@render field(t.elapsed, elapsed(run.startedAt, run.elapsedMs, active))}
    </dl>
    {#if run.error}<p class="error-text">{run.error}</p>{/if}
  </article>
{/snippet}
<aside class="card detail" aria-label={t.details}>
  <header class="detail-header">
    <p class="eyebrow">{t.inspector}</p>
    <div class="row"><h2>{node.name}</h2><span class="status-pill {node.status}"><i class="dot {node.status}"></i>{t[node.status]}</span></div>
    <dl class="identity">
      {@render field(t.kind, t.kinds[node.kind])}
      {@render field(t.provider, node.provider)}
      {@render field(t.tool, node.tool, true)}
    </dl>
  </header>
  <div class="detail-content">
    {#if node.lastError}<section class="last-error"><h3>{t.lastError}</h3><p>{node.lastError.message}</p><small>{date(node.lastError.at)}</small></section>{/if}
    {#if node.kind === 'lead'}
      <section><div class="section-title"><h3>{t.sessions}</h3><span>{node.sessions?.length ?? 0}</span></div>
        {#each node.sessions ?? [] as session (session.id)}
          <article class="record">
            <div class="record-title row"><h4>{session.title || '—'}</h4><span class="outcome {session.status}">{session.status === 'running' ? t.running : t.idle}</span></div>
            <p class="model mono">{model(session.model)}</p>
            {#if session.status === 'running' && controlAvailable}
              <div class="control-actions">
                <button type="button" onclick={() => picker = { childSessionId: session.id, runId: null, label: session.title || session.id, model: session.model }}>Change model</button>
              </div>
            {/if}
            <dl>
              {@render field(t.session, session.id, true)}
              {@render field(t.cwd, session.cwd, true)}
              {@render field(t.preset, session.agentPreset)}
              {@render field(t.start, date(session.startedAt))}
              {@render field(t.elapsed, elapsed(session.startedAt, session.elapsedMs, session.status === 'running'))}
              {@render field(t.activity, date(session.lastActivityAt))}
            </dl>
            {#if session.lastError}<p class="error-text">{session.lastError.message}</p><small>{date(session.lastError.at)}</small>{/if}
          </article>
        {:else}<p class="empty-section">{t.none}</p>{/each}
      </section>
    {/if}
    <section><div class="section-title"><h3>{t.runs}</h3><span>{node.activeRuns.length}</span></div>
      {#each node.activeRuns as run (run.runId)}{@render runRecord(run, true)}{:else}<p class="empty-section">{t.noRuns}</p>{/each}
    </section>
    <section><div class="section-title"><h3>{t.processes}</h3><span>{node.activeProcesses.length}</span></div>
      {#each node.activeProcesses as process (process.pid)}
        <article class="record"><div class="record-title row"><h4>PID {process.pid}</h4><span class="outcome running">{t.external}</span></div>
          <p class="model mono">{model(process.model ?? null)}</p>
          <dl>
            {@render field('PPID', process.ppid)}
            {@render field(t.profile, process.profile)}
            {@render field(t.command, process.command, true)}
            {@render field(t.start, date(process.startedAt))}
            {@render field(t.elapsed, elapsed(process.startedAt, process.elapsedMs, true))}
          </dl>
        </article>
      {:else}<p class="empty-section">{t.noProcesses}</p>{/each}
    </section>
    <section><div class="section-title"><h3>{t.recent}</h3><span>{history.length}</span></div>
      {#each history as run (run.runId)}{@render runRecord(run, false)}{:else}<p class="empty-section">{t.none}</p>{/each}
    </section>
    <section><div class="section-title"><h3>{t.history}</h3><span>{node.recentExternalSessions.length}</span></div>
      {#each node.recentExternalSessions as session (session.id)}
        <article class="record"><h4>{session.taskTitle || '—'}</h4><p class="model mono">{model(session.model)}</p>
          <dl>
            {@render field(t.provider, session.provider)}
            {@render field(t.profile, session.profile)}
            {@render field(t.session, session.id, true)}
            {@render field(t.activity, date(session.lastActivityAt))}
            {@render field(t.path, session.path, true)}
          </dl>
        </article>
      {:else}<p class="empty-section">{t.none}</p>{/each}
    </section>
    <div class="detail-foot row"><Icon name="activity" size={13}/><span>{t.localObservation}</span></div>
    {#if control && !control.available}
      <p class="control-note" role="status">Control plane unavailable{control.reason ? `: ${control.reason}` : ''}. Model changes and interrupts are disabled.</p>
    {/if}
  </div>
</aside>
{#if picker}
  <ModelPicker childSessionId={picker.childSessionId} runId={picker.runId} label={picker.label} currentModel={picker.model} onclose={() => picker = null} onchanged={(outcome) => switched(picker!.runId ?? '', outcome)}/>
{/if}
<style>
  .detail {animation:inspector-enter var(--motion-panel) var(--ease-enter) both;min-width:0;align-self:start;position:sticky;top:0;max-height:calc(100dvh - 162px);overflow:auto;scrollbar-width:thin}
  .detail-header {padding:var(--space-5);border-bottom:1px solid var(--line);background:var(--panel-solid)}.eyebrow {margin:0 0 13px}.detail-header .row {justify-content:space-between;flex-wrap:wrap;gap:12px}.detail-header h2 {font-size:19px;letter-spacing:-.5px}
  dl {margin:14px 0 0;display:grid;gap:10px}dl>div {display:grid;grid-template-columns:88px minmax(0,1fr);gap:10px}dt {font-size:11px;color:var(--secondary);padding-top:1px}dd {margin:0;overflow-wrap:anywhere;font-size:11px;line-height:1.6}.identity {margin-top:19px;gap:7px}.identity>div {grid-template-columns:60px minmax(0,1fr)}
  .detail-content>section {padding:var(--space-5);border-bottom:1px solid var(--line)}.section-title {display:flex;align-items:center;justify-content:space-between;gap:10px}.section-title h3 {font-size:12px;font-weight:600}.section-title>span {font-size:10px;color:var(--secondary);background:var(--raised);border-radius:var(--radius-sm);padding:2px 6px}
  .record {padding-top:17px}.record+.record {border-top:1px solid var(--line);margin-top:18px}.record-title {align-items:flex-start;justify-content:space-between;gap:8px}h4 {font-size:12px;font-weight:550;line-height:1.6;overflow-wrap:anywhere;margin:0}.model {font-size:10px;line-height:1.6;color:var(--secondary);overflow-wrap:anywhere;margin:7px 0 0}
  .outcome {font-size:9px;border:1px solid var(--edge);border-radius:var(--radius-sm);padding:3px 5px;white-space:nowrap;color:var(--secondary)}.outcome.running,.outcome.completed {color:var(--teal);border-color:color-mix(in srgb,var(--teal) 25%,transparent)}.outcome.error,.outcome.refusal {color:var(--red)}
  .empty-section {font-size:11px;color:var(--muted);margin:12px 0 0}.last-error {background:var(--error-soft)}.last-error h3 {color:var(--red);font-size:12px}.last-error p,.error-text {font-size:12px;line-height:1.7;overflow-wrap:anywhere;color:var(--red)}.detail-foot {padding:var(--space-4) var(--space-5);color:var(--muted);font-size:10px}
  .control-actions {margin-top:10px}.control-actions button {font-size:10px;padding:5px 9px}
  .switch-outcome {margin-top:8px;display:flex;flex-wrap:wrap;gap:6px 10px;align-items:baseline}
  .switch-outcome .outcome-name {font-size:10px;color:var(--ink);background:var(--raised);border-radius:var(--radius-sm);padding:2px 6px}
  .switch-outcome .outcome-detail {font-size:10px;line-height:1.6;color:var(--secondary);overflow-wrap:anywhere}
  .control-note {margin:0;padding:0 var(--space-5) var(--space-5);font-size:10px;line-height:1.7;color:var(--muted);overflow-wrap:anywhere}
  @keyframes inspector-enter {from {opacity:0;transform:translateY(6px)}to {opacity:1;transform:translateY(0)}}
  @media(max-width:1100px){.detail {position:static;max-height:none}}
</style>
