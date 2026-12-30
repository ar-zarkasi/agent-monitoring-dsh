import type {
  ActiveItem, AddDefinitionInput, ChangeResult, ControlStatus, Definition, Kind, ModelSelection,
  Node, PluginInstallResult, PluginInstallStatus, Run, Settings, Snapshot, SwitchOutcome, WizardState
} from './types';

const epoch = Date.now();
const key = 'agent-monitor.demo.v2';
let online = typeof location === 'undefined' || !new URLSearchParams(location.search).has('offline');
export function toggle() { online = !online; }
let state: Settings = {
  schemaVersion:2, errorWindowMs:300000, refreshIntervalMs:1500, theme:'dark', hiddenLanes:['fork','subagent'],
  includeExternal:true, wizardCompleted:false, dshStatePath:'/Users/demo/.dsh/agent-monitor/bridge-state.json'
};
let loaded = false;
export function settings() {
  if (!loaded) {
    loaded = true;
    try { state = { ...state, ...JSON.parse(localStorage.getItem(key) || '{}') }; }
    catch { /* Storage may be disabled in private windows. */ }
  }
  return state;
}
export function update(patch:Partial<Settings>) {
  state = { ...settings(), ...patch,
    errorWindowMs: Math.round(Math.min(86400000, Math.max(10000, patch.errorWindowMs ?? state.errorWindowMs))),
    refreshIntervalMs: Math.round(Math.min(10000, Math.max(500, patch.refreshIntervalMs ?? state.refreshIntervalMs)))
  };
  try { localStorage.setItem(key,JSON.stringify(state)); } catch { /* Keep in memory. */ }
  return state;
}
const catalog:[string,string,Kind][] = [
  ['lead','DSH Lead','lead'], ['claude','Claude Desktop','claude'], ['claude-code','Claude Code','claude'],
  ['codex','Codex','codex'], ['go-engineer','Go Engineer','specialist'],
  ['go-engineer-2','Go Engineer 2','specialist'], ['laravel-agent','Laravel Agent','specialist'],
  ['laravel-agent-2','Laravel Agent 2','specialist'], ['vue-engineer','Vue Engineer','specialist'],
  ['yii2-agent','Yii2 Agent','specialist'], ['fork','Fork','fork'], ['subagent','Subagent','generic']
];
export function wizard(): WizardState {
  return { dshProcessRunning:online, dshPid:online?71056:null, bridgeStateFile:settings().dshStatePath,
    bridgeFileExists:online, bridgeOnline:online, heartbeatAgeMs:online?Date.now()%1000:null,
    dshVersion:online?'0.4.0-rc.2':null, lanesVisible:online?catalog.filter(([id]) => id === 'lead' || !state.hiddenLanes.includes(id)).length:0, hasCompletedWizard:state.wizardCompleted };
}
const pluginScenario = typeof location === 'undefined' ? '' : new URLSearchParams(location.search).get('pluginInstall') || '';
let pluginStagedVersion: string | null = pluginScenario === 'installed' || pluginScenario === 'update' ? (pluginScenario === 'update' ? '0.2.0' : '0.2.1') : null;
export function pluginInstallStatus(): PluginInstallStatus {
  const bundledVersion = '0.2.1';
  if (pluginScenario === 'missing') return { resourcesAvailable: false, staged: false, stagedVersion: null, bundledVersion };
  return { resourcesAvailable: true, staged: pluginStagedVersion !== null, stagedVersion: pluginStagedVersion, bundledVersion };
}
export async function installDshPlugins(): Promise<PluginInstallResult> {
  if (pluginScenario === 'error') throw new Error('DSH_NOT_FOUND: DSH Desktop was not found (demo).');
  if (pluginScenario === 'waiting') {
    pluginStagedVersion = '0.2.1';
    return { profile: 'desktop', staged: ['dsh-bridge', 'dsh-provider-claude-continuable', 'dsh-provider-codex-continuable'], registered: true };
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  pluginStagedVersion = '0.2.1';
  online = true;
  return { profile: 'desktop', staged: ['dsh-bridge', 'dsh-provider-claude-continuable', 'dsh-provider-codex-continuable'], registered: true };
}
export function snapshot(): Snapshot {
  const now = Date.now();
  settings();
  const w = wizard();
  const nodes = catalog.map<Node>(([id,name,kind])=>({
    id,name,kind,tool:id==='lead'||id==='claude'?null:id==='subagent'?id:`subagent_${id.replaceAll('-','_')}`,
    provider:kind==='specialist'?'spawn':id, status:online?'idle':'offline', activeCount:0,
    activeRuns:[],activeProcesses:[],recentRuns:[],recentExternalSessions:[],
    lastStartedAt:null,lastEndedAt:null,lastOutcome:null,lastError:null
  }));
  const [lead, desktop, code, codex] = nodes;
  const failed = nodes.find(node => node.id === 'yii2-agent')!;
  const activeItems: ActiveItem[] = [];
  function activate(n:Node,item:Omit<ActiveItem,'nodeId'|'nodeName'|'elapsedMs'>) {
    n.activeCount++; n.status='active'; n.lastStartedAt=item.startedAt;
    activeItems.push({...item,nodeId:n.id,nodeName:n.name,elapsedMs:now-item.startedAt});
  }
  const model = { provider:'anthropic', model:'claude-sonnet-4-5' };
  if (online) {
    const session = { id:'session-90b9228c-5388-413c-a54f', title:'Coordinate release checks', cwd:'/Users/demo/Workspaces/atlas',
      agentPreset:null,model:{provider:'deepseek-official',model:'deepseek-flash'},startedAt:epoch-324000,
      elapsedMs:now-epoch+324000,lastActivityAt:now,lastError:null };
    lead.sessions=[{...session,status:'running'}];
    activate(lead,{...session,id:`lead:${session.id}`,sessionId:session.id,kind:'lead'});
    const run:Run = {runId:'run_3541b2ac',sessionId:'session-bca674a2-22ac',parentSessionId:session.id,provider:code.id,
      tool:code.tool,taskTitle:'Review API changes',model,local:false,startedAt:epoch-192000,endedAt:null,
      elapsedMs:now-epoch+192000,outcome:'running',error:null,source:'dsh-bridge'};
    code.activeRuns=[run]; code.recentRuns=[run];
    activate(code,{...run,id:`run:${run.runId}`,kind:'run',title:run.taskTitle});
    codex.recentRuns=[{...run,provider:codex.id,tool:codex.tool,runId:'run_94154',sessionId:'session-a38fb3',
      taskTitle:'Prepare changelog',model:{provider:'openai',model:'gpt-5.3-codex'},startedAt:epoch-300000,endedAt:epoch-210000,elapsedMs:90000,outcome:'completed'}];
    const at = epoch-32000;
    failed.lastError={message:'Model request timed out after 60 seconds. Try again later.',at};
    failed.recentRuns=[{...run,provider:failed.id,tool:failed.tool,runId:'run_31920',sessionId:'session-41b8e3',model:null,
      taskTitle:'Validate release build',startedAt:at-60000,endedAt:at,elapsedMs:60000,outcome:'error',error:failed.lastError.message}];
    if (now-at<=state.errorWindowMs) failed.status='error';
  }
  if (state.includeExternal) {
    const startedAt=epoch-74000, pid=81402, title='Inspect migration plan';
    desktop.activeProcesses=[{pid,ppid:412,profile:'default',kind:'claude',command:'/usr/local/bin/claude',startedAt,elapsedMs:now-startedAt,model}];
    desktop.recentExternalSessions=[{id:'d4419bc3-0771',provider:'claude',profile:'default',model,taskTitle:title,startedAt,
      lastActivityAt:now,elapsedMs:now-startedAt,active:true,path:'/Users/demo/.claude/projects/atlas/d4419bc3-0771.jsonl'}];
    activate(desktop,{id:`process:${pid}`,kind:'process',pid,title,model,startedAt,sessionId:'d4419bc3-0771',provider:'claude'});
  }
  const summary={active:0,error:0,idle:0,offline:0,total:nodes.length};
  for (const n of nodes) summary[n.status]++;
  return { generatedAt:now, dsh:{online,heartbeatAgeMs:w.heartbeatAgeMs,version:w.dshVersion,pid:w.dshPid,statePath:w.bridgeStateFile},
    errorWindowMs:state.errorWindowMs,summary,nodes,activeItems:activeItems.sort((a,b)=>b.startedAt-a.startedAt) };
}

/* Control-plane stubs (spec §9). The browser demo has no DSH bridge, so the
   panel renders against fixtures: one app-generated, one foreign, one app-override. */

let definitionRows: Definition[] = [
  { id:'tool-subagent-researcher', entryId:'include:tool-subagent-researcher', kind:'preset-tool', toolName:'subagent_researcher', laneId:'researcher',
    providerName:null, presetId:'researcher', model:{provider:'anthropic',model:''}, bundleName:'generated-researcher',
    owned:'app-generated', enabled:true, removable:true },
  { id:'tool-subagent-claude', entryId:'include:tool-subagent-claude', kind:'provider-tool', toolName:'subagent_claude', laneId:'claude',
    providerName:'claude', presetId:null, model:{provider:'anthropic',model:''}, bundleName:'claude-subagent-profiles',
    owned:'foreign', enabled:true, removable:false },
  { id:'tool-subagent-codex', entryId:'include:tool-subagent-codex', kind:'provider-tool', toolName:'subagent_codex', laneId:'codex',
    providerName:'codex', presetId:null, model:{provider:'openai',model:'gpt-5.3-codex'}, bundleName:'override-codex',
    owned:'app-override', enabled:false, removable:false }
];

export function controlStatus(): ControlStatus {
  return online
    ? { available:true, reason:null }
    : { available:false, reason:'control plane unavailable: socket file missing' };
}

export function definitions(): Definition[] { return definitionRows.map(d => ({...d})); }

export function addDefinition(input: AddDefinitionInput): ChangeResult {
  if (definitionRows.some(d => d.laneId === input.slug)) {
    throw new Error(`DUPLICATE_SLUG: a definition named "${input.slug}" already exists`);
  }
  const tool = input.kind === 'provider-tool' || input.kind === 'preset-tool'
    ? input.toolName
    : input.toolName ?? `subagent_${input.slug.replaceAll('-', '_')}`;
  const model = input.kind === 'provider-tool' ? input.model ?? null
    : input.kind === 'preset-tool' ? input.agentOptions ?? null : input.agentOptions ?? null;
  definitionRows = [...definitionRows, {
    id:`tool-${tool}`, kind: input.kind === 'preset-create-tool' ? 'preset-tool' : input.kind,
    toolName: tool, laneId: input.slug, providerName:null,
    presetId: input.kind === 'preset-tool' ? input.agentPreset : input.slug,
    model, bundleName:`generated-${input.slug}`, owned:'app-generated', enabled:true, removable:true
  }];
  return { changed:true, application:'applied', restartReason:null, stage:'install', target:`generated-${input.slug}` };
}

export function removeDefinition(bundleName: string): ChangeResult {
  const target = definitionRows.find(d => d.bundleName === bundleName);
  if (!target) throw new Error(`NOT_FOUND: no definition in bundle "${bundleName}"`);
  if (!target.removable) throw new Error('NOT_OWNED: this definition belongs to a bundle the app did not create');
  definitionRows = definitionRows.filter(d => d.bundleName !== bundleName);
  return { changed:true, application:'applied', restartReason:null, stage:'remove', target:bundleName };
}

export function setDefinitionEnabled(entryId: string, enabled: boolean): ChangeResult {
  const target = definitionRows.find(d => d.id === entryId);
  if (!target) throw new Error(`NOT_FOUND: no definition with id "${entryId}"`);
  definitionRows = definitionRows.map(d => d.id === entryId ? {...d, enabled} : d);
  return { changed:true, application:'applied', restartReason:null, stage:'enable', target:entryId };
}

export function setDefinitionDefaultModel(
  targetId: string, provider: string, model: string, reasoningEffort?: string
): ChangeResult {
  const target = definitionRows.find(d => d.id === targetId);
  if (!target) throw new Error(`NOT_FOUND: no definition with id "${targetId}"`);
  definitionRows = definitionRows.map(d => d.id === targetId
    ? {...d, model:{provider, model, ...(reasoningEffort ? {reasoningEffort} : {})}}
    : d);
  return { changed:true, application:'applied', restartReason:null, stage:'model', target:targetId };
}

export function selectChildModel(
  childSessionId: string, provider: string, model: string, reasoningEffort?: string
): ModelSelection {
  if (childSessionId === 'session-bca674a2-22ac') {
    throw new Error('CONTINUATION_UNAVAILABLE: the child session is no longer live');
  }
  return { provider, model, ...(reasoningEffort ? {reasoningEffort} : {}) };
}

export function interruptChild(childSessionId: string): void {
  if (childSessionId === 'session-bca674a2-22ac') {
    throw new Error('NOT_RESUMABLE: this child cannot be resumed');
  }
}

/* Fase 2 external switch fixtures (spec §10.4). The browser demo has no DSH
   bridge, so the continuable-run list is a fixture and the switch answers
   with the same terminal outcomes the real providers return — including the
   honest `hard-stopped` detail, which the UI must show verbatim. */

const continuableRunIds = ['run_3541b2ac'];

export function listExternalContinuable(): string[] {
  return online ? [...continuableRunIds] : [];
}

export function switchExternalModel(
  runId: string, provider: string, model: string, graceMs?: number
): SwitchOutcome {
  if (!continuableRunIds.includes(runId)) {
    throw new Error(`TARGET_NOT_FOUND: no continuable run: ${runId}`);
  }
  if (!model.trim()) {
    return { outcome: 'failed', detail: 'selection.model must be a non-empty string' };
  }
  /* A Codex turn that does not reach its boundary is hard-stopped; the demo
     reproduces that path so the honest cost note is visible without a live
     provider. */
  if (provider === 'openai') {
    return {
      outcome: 'hard-stopped',
      detail: 'turn aborted before boundary; in-flight tool effects may be incomplete'
    };
  }
  return { outcome: 'switched', detail: null };
}
