// @local/agent-monitor-bridge
//
// DSH Host-only plugin. Derives a snapshot of lead + subagent activity from
// live DSH services/events and writes it atomically to a local JSON file
// (bridge-state.json) with a <=1000ms heartbeat, for the standalone
// Agent Monitoring dashboard to read. Never writes anything back into DSH
// session logs; this module is a one-way, best-effort observer and must
// never crash the host on a bad event.
//
// See ../docs/CONTRACT.md (section 1) for the exact output schema.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startControlServer } from './control/socket-server.js';

/** Plugin services this bridge needs directly from `ctx`. Optional services
 * (`pluginManager`, `subagents`) are read lazily via `ctx.get(...)` because
 * this Cordis version has no optional-inject syntax; listing them here would
 * make them required and block the read-only bridge on leaner profiles. */
export const inject = ['agents', 'sessions', 'tools'];

const HEARTBEAT_INTERVAL_MS = 1000;
const DEBOUNCE_WRITE_MS = 100;
const TASK_TITLE_TTL_MS = 120_000;
const MAX_RECENT_RUNS = 10;
const MAX_ERROR_MESSAGE_LEN = 300;
const MAX_TASK_TITLE_LEN = 120;
const DEFAULT_ERROR_WINDOW_MS = 5 * 60 * 1000;

/** Tool name -> lane id, or null if not a subagent tool. */
export function computeLaneIdFromToolName(name) {
  if (typeof name !== 'string' || name.length === 0) return null;
  if (name === 'subagent') return 'subagent';
  if (name.startsWith('subagent_')) {
    const suffix = name.slice('subagent_'.length);
    if (!suffix) return null;
    return suffix.replace(/_/g, '-');
  }
  return null;
}

/** Generic built-in lanes seeded even when the root tool registry does not
 * list them (DSH registers these per-agent). Every other lane is discovered
 * dynamically from `ctx.tools.getAll()` and subagent events. */
const BUILTIN_LANE_INFO = new Map([
  ['fork', { name: 'Fork', kind: 'fork', tool: 'subagent_fork' }],
  ['subagent', { name: 'Subagent', kind: 'generic', tool: 'subagent' }],
]);

const BUILTIN_LANE_ORDER = [...BUILTIN_LANE_INFO.keys()];

/** Routing provider: its lane is the child session's `agentPreset`, not a
 * lane named `spawn`. */
const SPAWN_PROVIDER = 'spawn';

/** Short all-letter lane id segments that are ordinary words (or brand names)
 * rather than acronyms, so they stay title-case instead of being uppercased.
 * Generic words only; never user-specific profile names. */
const TITLE_CASE_SHORT_SEGMENTS = new Set([
  'a', 'all', 'an', 'and', 'app', 'at', 'bot', 'box', 'by', 'dev', 'doc', 'for',
  'go', 'in', 'is', 'it', 'job', 'key', 'my', 'new', 'of', 'old', 'on', 'or',
  'per', 'run', 'the', 'to', 'via', 'vue', 'web',
]);

/**
 * @param {import('./types').BridgeCtx} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config = {}) {
  const startedAt = Date.now();
  const errorWindowMs = Number.isFinite(config?.errorWindowMs) ? Number(config.errorWindowMs) : DEFAULT_ERROR_WINDOW_MS;

  /** @type {Map<string, LaneState>} */
  const lanesMap = new Map();
  /** @type {Map<string, {runningSince: number|null, lastElapsedMs: number|null, lastActivityAt: number, lastError: {message:string, at:number}|null}>} */
  const leadTracking = new Map();
  /** @type {Map<string, {title: string, model: object|null, at: number}>} */
  const taskTitleQueue = new Map();
  /** runId -> laneId */
  const runIndexByRunId = new Map();
  /** child agent id -> runId */
  const agentIdToRunId = new Map();

  let debounceTimer = null;

  function safeLog(...args) {
    try {
      const warn = ctx.logger?.warn ?? ctx.logger?.error ?? console.warn;
      warn.call(ctx.logger ?? console, '[agent-monitor-bridge]', ...args);
    } catch {
      // last resort: swallow. Logging must never throw.
    }
  }

  function guard(label, fn) {
    return (...args) => {
      try {
        fn(...args);
      } catch (err) {
        safeLog(`handler error (${label})`, err);
      }
    };
  }

  // ---------------------------------------------------------------------
  // Catalog helpers
  // ---------------------------------------------------------------------

  function humanize(id) {
    return id
      .split('-')
      .filter(Boolean)
      .map((w) => {
        const lower = w.toLowerCase();
        if (/^[a-z]{1,3}$/i.test(w) && !TITLE_CASE_SHORT_SEGMENTS.has(lower)) {
          return w.toUpperCase();
        }
        return w.charAt(0).toUpperCase() + w.slice(1);
      })
      .join(' ');
  }

  function guessKind(id, provider) {
    const s = `${id} ${provider ?? ''}`.toLowerCase();
    if (s.includes('claude')) return 'claude';
    if (s.includes('codex')) return 'codex';
    if (id === 'fork') return 'fork';
    if (id === 'subagent') return 'generic';
    return 'specialist';
  }

  function ensureLane(id, toolName, provider) {
    const laneId = id || 'subagent';
    let lane = lanesMap.get(laneId);
    if (!lane) {
      const known = BUILTIN_LANE_INFO.get(laneId);
      const kind = known?.kind ?? guessKind(laneId, provider);
      // Claude and Codex lanes are direct providers: the event provider name
      // is the lane id itself, so attribute it without a hardcoded list.
      const directProvider = kind === 'claude' || kind === 'codex';
      lane = {
        id: laneId,
        name: known?.name ?? humanize(laneId),
        kind,
        tool: toolName ?? known?.tool ?? null,
        provider: provider ?? (directProvider ? laneId : null),
        lastStartedAt: null,
        lastEndedAt: null,
        lastOutcome: null,
        lastError: null,
        recentRuns: [],
        activeRuns: new Map(),
      };
      lanesMap.set(laneId, lane);
    } else {
      if (toolName) lane.tool = toolName;
      if (provider) lane.provider = provider;
    }
    return lane;
  }

  function refreshCatalogFromTools() {
    try {
      const tools = ctx.tools?.getAll?.() ?? [];
      if (!Array.isArray(tools)) return;
      const seenLaneIds = new Set();
      for (const tool of tools) {
        const name = tool?.name;
        const laneId = computeLaneIdFromToolName(name);
        if (!laneId) continue;
        seenLaneIds.add(laneId);
        ensureLane(laneId, name, null);
      }
      // Drop lanes whose definition/provider row was removed. Keep built-ins
      // and lanes with an active run, ignore transient empty catalogs, and let
      // a provider-only lane (provider added before its tool registered)
      // survive a short grace period before pruning.
      if (tools.length > 0) {
        const now = Date.now();
        for (const lane of [...lanesMap.values()]) {
          if (BUILTIN_LANE_INFO.has(lane.id) || lane.activeRuns.size > 0) continue;
          if (seenLaneIds.has(lane.id)) { lane._missingSince = null; continue; }
          if (lane.tool) { lanesMap.delete(lane.id); continue; }
          if (lane._missingSince == null) { lane._missingSince = now; continue; }
          if (now - lane._missingSince >= 5000) lanesMap.delete(lane.id);
        }
      }
    } catch (err) {
      safeLog('failed to read tool catalog', err);
    }
  }

  function sortedLanes() {
    const builtinIndex = new Map(BUILTIN_LANE_ORDER.map((id, i) => [id, i]));
    return [...lanesMap.values()].sort((a, b) => {
      const ia = builtinIndex.get(a.id);
      const ib = builtinIndex.get(b.id);
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return 1;
      if (ib !== undefined) return -1;
      return a.id.localeCompare(b.id);
    });
  }

  // ---------------------------------------------------------------------
  // Shared small utilities
  // ---------------------------------------------------------------------

  function truncate(value, maxLen) {
    if (value == null) return value;
    const s = String(value);
    return s.length > maxLen ? s.slice(0, maxLen) : s;
  }

  function extractAssistantMessageText(message) {
    try {
      if (!message) return null;
      if (typeof message === 'string') return message;
      const blocks = Array.isArray(message?.content)
        ? message.content
        : Array.isArray(message?.blocks)
          ? message.blocks
          : null;
      if (Array.isArray(blocks)) {
        const text = blocks
          .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
          .map((b) => b.text ?? '')
          .join(' ')
          .trim();
        return text || null;
      }
      if (typeof message?.text === 'string') return message.text;
      return null;
    } catch {
      return null;
    }
  }

  function extractErrorMessage(error) {
    try {
      if (error == null) return 'Unknown error';
      if (typeof error === 'string') return error;
      if (typeof error?.message === 'string') return error.message;
      return JSON.stringify(error);
    } catch {
      return 'Unknown error';
    }
  }

  function isRootHeader(header) {
    return !!header && header.origin !== 'subagent';
  }

  // ---------------------------------------------------------------------
  // Lead (root agent/session) tracking
  // ---------------------------------------------------------------------

  function buildLead(now) {
    const sessions = [];
    try {
      const agents = ctx.agents?.list?.() ?? [];
      for (const agent of agents) {
        try {
          const session = agent?.session;
          const header = session?.header;
          if (!isRootHeader(header)) continue;

          const id = header.id ?? agent.id;
          const track = leadTracking.get(agent.id) ?? {
            runningSince: null,
            lastElapsedMs: null,
            lastActivityAt: now,
            lastError: null,
          };

          let title = null;
          try {
            title = ctx.get?.('sessionTitle')?.get?.(session)?.title ?? null;
          } catch {
            title = null;
          }

          let model = null;
          try {
            model = agent.model?.current?.() ?? null;
          } catch {
            model = null;
          }

          const status = agent.status === 'running' ? 'running' : 'idle';

          sessions.push({
            id,
            title,
            cwd: header.cwd ?? null,
            agentPreset: header.agentPreset ?? null,
            model,
            status,
            startedAt: status === 'running' ? (track.runningSince ?? now) : null,
            elapsedMs:
              status === 'running'
                ? now - (track.runningSince ?? now)
                : (track.lastElapsedMs ?? null),
            lastActivityAt: track.lastActivityAt ?? now,
            lastError: track.lastError ?? null,
          });
        } catch (err) {
          safeLog('failed to read one agent for lead sessions', err);
        }
      }
    } catch (err) {
      safeLog('failed to list agents for lead sessions', err);
    }

    const activeSessions = sessions.filter((s) => s.status === 'running').length;
    let lastError = null;
    for (const s of sessions) {
      if (s.lastError && (!lastError || s.lastError.at > lastError.at)) lastError = s.lastError;
    }

    return { id: 'lead', name: 'DSH Lead', activeSessions, sessions, lastError };
  }

  // ---------------------------------------------------------------------
  // Subagent run tracking
  // ---------------------------------------------------------------------

  function resolveChildModel(agentId) {
    if (!agentId) return null;
    try {
      const agent = ctx.agents?.get?.(agentId);
      const current = agent?.model?.current?.();
      if (!current || typeof current !== 'object' || Array.isArray(current)) return null;
      const { provider, model, reasoningEffort } = current;
      if (typeof provider !== 'string' || !provider.trim() || typeof model !== 'string' || !model.trim()) {
        return null;
      }
      const resolved = { provider, model };
      if (typeof reasoningEffort === 'string' && reasoningEffort.trim()) {
        resolved.reasoningEffort = reasoningEffort;
      }
      return resolved;
    } catch {
      // Child lookup/model state can disappear during disposal; retry later.
      return null;
    }
  }

  function refreshActiveRunModels() {
    for (const lane of lanesMap.values()) {
      for (const run of lane.activeRuns.values()) {
        if (run.model == null && run.sessionId) {
          run.model = resolveChildModel(run.sessionId);
        }
      }
    }
  }

  function resolveLaneId(info) {
    const provider = info?.provider;
    if (provider === 'spawn') {
      try {
        const childSession = ctx.sessions?.get?.(info.id);
        const preset = childSession?.header?.agentPreset;
        return preset || 'subagent';
      } catch {
        return 'subagent';
      }
    }
    if (provider === 'fork') return 'fork';
    if (typeof provider === 'string' && provider.length > 0) return provider;
    return 'subagent';
  }

  function serializeLane(lane, now) {
    const activeRuns = [...lane.activeRuns.values()].map((r) => ({
      runId: r.runId,
      sessionId: r.sessionId,
      parentSessionId: r.parentSessionId,
      provider: r.provider,
      tool: r.tool,
      taskTitle: r.taskTitle,
      model: r.model,
      local: r.local,
      startedAt: r.startedAt,
      elapsedMs: now - r.startedAt,
    }));
    return {
      id: lane.id,
      name: lane.name,
      kind: lane.kind,
      tool: lane.tool,
      provider: lane.provider,
      running: activeRuns.length,
      activeRuns,
      lastStartedAt: lane.lastStartedAt,
      lastEndedAt: lane.lastEndedAt,
      lastOutcome: lane.lastOutcome,
      lastError: lane.lastError,
      recentRuns: lane.recentRuns,
    };
  }

  function sweepTaskTitleQueue() {
    const now = Date.now();
    for (const [key, entry] of taskTitleQueue) {
      if (now - entry.at > TASK_TITLE_TTL_MS) taskTitleQueue.delete(key);
    }
  }

  // ---------------------------------------------------------------------
  // Event handlers
  // ---------------------------------------------------------------------

  function handleAgentCreated({ agent } = {}) {
    if (!agent) return;
    const header = agent.session?.header;
    if (isRootHeader(header)) {
      const now = Date.now();
      leadTracking.set(agent.id, {
        runningSince: agent.status === 'running' ? now : null,
        lastElapsedMs: null,
        lastActivityAt: now,
        lastError: null,
      });
    }
    scheduleDebouncedWrite();
  }

  function handleAgentDisposed({ agent } = {}) {
    if (!agent) return;
    leadTracking.delete(agent.id);
    scheduleDebouncedWrite();
  }

  function handleAgentStatus({ agent, status } = {}) {
    if (!agent) return;
    const now = Date.now();
    const header = agent.session?.header;
    if (isRootHeader(header)) {
      const track = leadTracking.get(agent.id) ?? {
        runningSince: null,
        lastElapsedMs: null,
        lastActivityAt: now,
        lastError: null,
      };
      track.lastActivityAt = now;
      if (status === 'running') {
        if (track.runningSince == null) track.runningSince = now;
        track.lastError = null; // clear root error when status becomes running
      } else if (track.runningSince != null) {
        track.lastElapsedMs = now - track.runningSince;
        track.runningSince = null;
      }
      leadTracking.set(agent.id, track);
    }
    scheduleDebouncedWrite();
  }

  function handleAgentError({ agent, error } = {}) {
    if (!agent) return;
    const now = Date.now();
    const message = truncate(extractErrorMessage(error), MAX_ERROR_MESSAGE_LEN);
    const header = agent.session?.header;
    if (isRootHeader(header)) {
      const track = leadTracking.get(agent.id) ?? {
        runningSince: null,
        lastElapsedMs: null,
        lastActivityAt: now,
        lastError: null,
      };
      track.lastError = { message, at: now };
      track.lastActivityAt = now;
      leadTracking.set(agent.id, track);
    } else {
      const runId = agentIdToRunId.get(agent.id);
      const laneId = runId ? runIndexByRunId.get(runId) : null;
      if (laneId && lanesMap.has(laneId)) {
        lanesMap.get(laneId).lastError = { message, at: now };
      }
    }
    scheduleDebouncedWrite();
  }

  function handleSubagentStart(info) {
    if (!info || !info.runId) return;
    const laneId = resolveLaneId(info);
    const lane = ensureLane(laneId, null, info.provider ?? null);

    const key = `${info.parentSessionId}|${laneId}`;
    let taskTitle = '';
    let model = null;
    const queued = taskTitleQueue.get(key);
    if (queued && Date.now() - queued.at <= TASK_TITLE_TTL_MS) {
      taskTitle = queued.title ?? '';
      model = queued.model ?? null;
      taskTitleQueue.delete(key);
    }

    const run = {
      runId: info.runId,
      sessionId: info.id ?? null,
      parentSessionId: info.parentSessionId ?? null,
      provider: info.provider ?? null,
      tool: lane.tool ?? null,
      taskTitle,
      model,
      local: !!info.local,
      startedAt: Date.now(),
    };

    if (run.model == null && run.sessionId) {
      run.model = resolveChildModel(run.sessionId);
    }

    lane.activeRuns.set(info.runId, run);
    lane.lastStartedAt = run.startedAt;
    runIndexByRunId.set(info.runId, laneId);
    if (info.id) agentIdToRunId.set(info.id, info.runId);

    scheduleDebouncedWrite();
  }

  function handleSubagentEnd(info) {
    if (!info || !info.runId) return;
    const laneId = runIndexByRunId.get(info.runId) ?? resolveLaneId(info);
    const lane = ensureLane(laneId, null, info.provider ?? null);
    const endedAt = Date.now();

    let run = lane.activeRuns.get(info.runId);
    if (!run) {
      run = {
        runId: info.runId,
        sessionId: info.id ?? null,
        parentSessionId: info.parentSessionId ?? null,
        provider: info.provider ?? null,
        tool: lane.tool ?? null,
        taskTitle: '',
        model: null,
        local: !!info.local,
        startedAt: endedAt,
      };
    }

    if (run.model == null) {
      run.model = resolveChildModel(info.id ?? run.sessionId);
    }

    const outcome = info.stopReason ?? null;
    let errorMessage = null;
    if (outcome === 'error' || outcome === 'refusal') {
      errorMessage = truncate(extractAssistantMessageText(info.lastAssistantMessage) ?? outcome, MAX_ERROR_MESSAGE_LEN);
    }

    const elapsedMs = endedAt - run.startedAt;
    const recentRun = {
      runId: run.runId,
      sessionId: run.sessionId,
      parentSessionId: run.parentSessionId,
      provider: run.provider,
      tool: run.tool,
      taskTitle: run.taskTitle,
      model: run.model,
      local: run.local,
      startedAt: run.startedAt,
      endedAt,
      elapsedMs,
      outcome,
      error: errorMessage,
    };

    lane.recentRuns.unshift(recentRun);
    if (lane.recentRuns.length > MAX_RECENT_RUNS) lane.recentRuns.length = MAX_RECENT_RUNS;

    lane.activeRuns.delete(info.runId);
    lane.lastEndedAt = endedAt;
    lane.lastOutcome = outcome;
    if (outcome === 'error' || outcome === 'refusal') {
      lane.lastError = { message: errorMessage, at: endedAt };
    } else if (outcome === 'completed') {
      lane.lastError = null;
    }

    runIndexByRunId.delete(info.runId);
    if (info.id) agentIdToRunId.delete(info.id);

    scheduleDebouncedWrite();
  }

  function handleSessionEvent(session, event) {
    if (!event || event.type !== 'tool/call') return;
    const data = event.data;
    const laneId = computeLaneIdFromToolName(data?.name);
    if (!laneId) return;

    let args = {};
    try {
      args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : (data.arguments ?? {});
    } catch {
      args = {};
    }

    const description =
      args?.description || args?.name || (typeof args?.prompt === 'string' ? args.prompt.slice(0, 80) : '') || '';
    const title = truncate(String(description), MAX_TASK_TITLE_LEN);

    let model = null;
    if (args?.provider || args?.model) {
      model = { provider: args.provider ?? null, model: args.model ?? null };
      if (args.reasoning_effort) model.reasoningEffort = args.reasoning_effort;
    }

    const parentId = session?.header?.id;
    if (!parentId) return;
    const key = `${parentId}|${laneId}`;
    taskTitleQueue.set(key, { title, model, at: Date.now() });
  }

  function handleProviderAdded(provider) {
    const name = typeof provider === 'string' ? provider : provider?.name;
    refreshCatalogFromTools();
    // A provider-added event can arrive before its tool is visible in the
    // root tool registry; add the provider's lane eagerly. `spawn` is a
    // routing provider (lane = child agentPreset), not a lane of its own.
    if (
      typeof name === 'string' &&
      name.length > 0 &&
      name !== SPAWN_PROVIDER &&
      !BUILTIN_LANE_INFO.has(name)
    ) {
      ensureLane(name, null, name);
    }
    scheduleDebouncedWrite();
  }

  function handleProviderRemoved(provider) {
    const name = typeof provider === 'string' ? provider : provider?.name;
    refreshCatalogFromTools();
    if (
      typeof name === 'string' &&
      name.length > 0 &&
      name !== SPAWN_PROVIDER &&
      !BUILTIN_LANE_INFO.has(name)
    ) {
      const lane = lanesMap.get(name);
      if (lane && lane.activeRuns.size === 0) lanesMap.delete(name);
    }
    scheduleDebouncedWrite();
  }

  // ---------------------------------------------------------------------
  // State file I/O
  // ---------------------------------------------------------------------

  function stateDir() {
    const override = process.env.DSH_AGENT_MONITOR_STATE_DIR;
    if (override && override.length > 0) return override;
    return path.join(os.homedir(), '.dsh', 'agent-monitor');
  }

  function computeSummary(lead, lanes, now) {
    let active = 0;
    let idle = 0;
    let error = 0;

    if (lead.activeSessions > 0) {
      active++;
    } else if (lead.lastError && now - lead.lastError.at <= errorWindowMs) {
      error++;
    } else {
      idle++;
    }

    for (const lane of lanes) {
      if (lane.running > 0) {
        active++;
      } else if (lane.lastError && now - lane.lastError.at <= errorWindowMs) {
        error++;
      } else {
        idle++;
      }
    }

    return { active, idle, error };
  }

  function buildState(now) {
    const lead = buildLead(now);
    const lanes = sortedLanes().map((lane) => serializeLane(lane, now));
    return {
      schemaVersion: 1,
      source: 'dsh-bridge',
      instanceId: `dsh-${process.pid}`,
      dshVersion: process.env.DSH_CLIENT_VERSION ?? null,
      pid: process.pid,
      startedAt,
      heartbeatAt: now,
      lead,
      lanes,
      summary: computeSummary(lead, lanes, now),
    };
  }

  function writeStateFile() {
    try {
      // Native children may select a model only after their start event.
      refreshActiveRunModels();
      const dir = stateDir();
      fs.mkdirSync(dir, { recursive: true });
      const now = Date.now();
      const state = buildState(now);
      const finalPath = path.join(dir, 'bridge-state.json');
      const tmpPath = path.join(dir, `.bridge-state.json.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
      const json = JSON.stringify(state, null, 2);
      fs.writeFileSync(tmpPath, json, { encoding: 'utf8' });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // best effort: some filesystems (e.g. exfat) do not support chmod
      }
      fs.renameSync(tmpPath, finalPath);
      try {
        fs.chmodSync(finalPath, 0o600);
      } catch {
        // best effort
      }
    } catch (err) {
      safeLog('failed to write state file', err);
    }
  }

  function scheduleDebouncedWrite() {
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      writeStateFile();
    }, DEBOUNCE_WRITE_MS);
  }

  // ---------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------

  function on(event, handler) {
    try {
      ctx.on(event, guard(event, handler), { global: true });
    } catch (err) {
      safeLog(`failed to subscribe to ${event}`, err);
    }
  }

  refreshCatalogFromTools();

  // Always expose the generic built-in lanes. Some subagent tools (the
  // generic `subagent` and `subagent_fork`) are registered per-agent instead
  // of in the root tool registry that ctx.tools.getAll() returns, so
  // discovery alone would drop those two lanes on a live DSH profile.
  for (const [id, info] of BUILTIN_LANE_INFO) {
    ensureLane(id, info.tool, null);
  }

  // Write the state file synchronously so consumers see the discovered
  // catalog immediately after apply(), before the first heartbeat tick.
  writeStateFile();

  on('agent/created', handleAgentCreated);
  on('agent/disposed', handleAgentDisposed);
  on('agent/status', handleAgentStatus);
  on('agent/error', handleAgentError);
  on('subagent/start', handleSubagentStart);
  on('subagent/end', handleSubagentEnd);
  on('subagent/provider-added', handleProviderAdded);
  on('subagent/provider-removed', handleProviderRemoved);
  on('session/event', handleSessionEvent);

  // Heartbeat: rewrite at least every 1000ms while the plugin is active.
  ctx.effect(() => {
    const timer = setInterval(() => {
      sweepTaskTitleQueue();
      refreshCatalogFromTools();
      writeStateFile();
    }, HEARTBEAT_INTERVAL_MS);
    return () => clearInterval(timer);
  });

  ctx.effect(() => {
    const controlServer = startControlServer(ctx, { stateDir: stateDir() });
    return () => controlServer.close();
  });

  // Ensure the debounce timer is cleared if the plugin is torn down mid-flight.
  ctx.effect(() => () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  });
}
