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

export interface PluginInstallStatus {
  resourcesAvailable: boolean;
  staged: boolean;
  stagedVersion: string | null;
  bundledVersion: string;
}

export interface PluginInstallResult {
  profile: string;
  staged: string[];
  registered: boolean;
}

/* Control-plane types (spec §9.1, §9.2, §9.2b). Field names mirror the
   `serde(rename_all = "camelCase")` structs in `src-tauri/src/control_models.rs`. */

export type DefinitionKind = 'provider-tool' | 'preset-tool' | 'other';
export type DefinitionOwned = 'app-generated' | 'app-override' | 'foreign';

export interface Definition {
  id: string;
  entryId?: string | null;
  kind: DefinitionKind;
  toolName: string | null;
  laneId: string | null;
  providerName: string | null;
  presetId: string | null;
  model: Model | null;
  bundleName: string | null;
  owned: DefinitionOwned;
  enabled: boolean;
  removable: boolean;
}

export interface ControlStatus {
  available: boolean;
  reason: string | null;
}

export interface ChangeResult {
  changed: boolean;
  application: string;
  restartReason: string | null;
  stage: string;
  target: string;
}

export interface ModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

/* Terminal outcome of an external (continuable) model switch, spec §10.4.
   `outcome` is one of `switched` / `hard-stopped` / `failed`; `detail` carries
   the provider's own honest text (e.g. the hard-stop cost note) and is shown
   verbatim — it is never replaced by a generic success message. */
export interface SwitchOutcome {
  outcome: string;
  detail: string | null;
}

export type Persona = { text: string } | { soulPath: string };

export type AddDefinitionInput =
  | { kind: 'provider-tool'; slug: string; claudeConfigDir?: string; codex?: boolean;
      permissionMode?: string; toolName: string; model?: Model }
  | { kind: 'preset-tool'; slug: string; agentPreset: string; toolName: string;
      modelSelection?: boolean; agentOptions?: Model }
  | { kind: 'preset-create-tool'; slug: string; displayName: string; description: string;
      persona: Persona; skillDirs?: string[]; toolName?: string;
      modelSelection?: boolean; agentOptions?: Model };
