export type Status = 'active' | 'idle' | 'error' | 'offline';
export type Kind = 'lead' | 'claude' | 'codex' | 'specialist' | 'fork' | 'generic';
export interface Model { provider: string; model: string; reasoningEffort?: string }
export interface Run {
  runId: string; sessionId: string; parentSessionId: string;
  provider: string; tool: string | null; taskTitle: string;
  model: Model | null; local: boolean;
  startedAt: number; endedAt: number | null; elapsedMs: number | null;
  outcome: 'running' | 'completed' | 'error' | 'refusal' | 'aborted' | 'max-tokens' | null;
  error: string | null; source: 'dsh-bridge';
}
export interface ExternalProcess {
  pid: number; ppid: number | null; kind: 'claude' | 'codex';
  profile: string | null; startedAt: number; elapsedMs: number; command: string;
  model?: Model | null;
}
export interface ExternalSession {
  id: string; provider: 'claude' | 'codex'; profile: string | null;
  path: string; model: Model | null; taskTitle: string | null;
  startedAt: number | null; lastActivityAt: number; elapsedMs: number | null;
  active: boolean;
}
export interface LeadSession {
  id: string; title: string | null; cwd: string | null; agentPreset: string | null;
  model: Model | null; status: 'running' | 'idle';
  startedAt: number | null; elapsedMs: number | null; lastActivityAt: number;
  lastError: { message: string; at: number } | null;
}
export interface Node {
  id: string; name: string; kind: Kind; tool: string | null; provider: string | null;
  status: Status; activeCount: number; sessions?: LeadSession[];
  activeRuns: Run[]; activeProcesses: ExternalProcess[]; recentRuns: Run[];
  recentExternalSessions: ExternalSession[];
  lastStartedAt: number | null; lastEndedAt: number | null;
  lastOutcome: string | null; lastError: { message: string; at: number } | null;
}
export interface ActiveItem {
  id: string; nodeId: string; nodeName: string; kind: 'lead' | 'run' | 'process';
  title: string; model: Model | null;
  sessionId?: string; runId?: string; pid?: number; provider?: string;
  startedAt: number; elapsedMs: number;
}
export interface Snapshot {
  generatedAt: number;
  dsh: {
    online: boolean; heartbeatAgeMs: number | null;
    version: string | null; pid: number | null; statePath: string;
  };
  errorWindowMs: number;
  summary: { active: number; idle: number; error: number; offline: number; total: number };
  nodes: Node[]; activeItems: ActiveItem[];
}
export interface Settings {
  schemaVersion: 2; errorWindowMs: number; refreshIntervalMs: number;
  dshStatePath: string; hiddenLanes: string[]; theme: 'system' | 'dark' | 'light';
  includeExternal: boolean; wizardCompleted: boolean;
}
export interface WizardState {
  dshProcessRunning: boolean; dshPid: number | null; bridgeStateFile: string;
  bridgeFileExists: boolean; bridgeOnline: boolean; heartbeatAgeMs: number | null;
  dshVersion: string | null; lanesVisible: number; hasCompletedWizard: boolean;
}
