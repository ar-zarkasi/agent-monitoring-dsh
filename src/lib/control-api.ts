import { invoke } from '@tauri-apps/api/core';
import type {
  AddDefinitionInput, ChangeResult, ControlStatus, Definition, ModelSelection, SwitchOutcome
} from './types';
import { browserDemo } from './api';
import * as demo from './demo';

/* Control-plane API (spec §8, §9, §12). Same `browserDemo ? demo.x() : invoke()`
   shape as `api.ts`, so the browser demo keeps working without Tauri. */

export const getControlStatus = async () =>
  browserDemo ? demo.controlStatus() : invoke<ControlStatus>('get_control_status');

export const listDefinitions = async () =>
  browserDemo ? demo.definitions() : invoke<Definition[]>('list_subagent_definitions');

export const addDefinition = async (input: AddDefinitionInput) =>
  browserDemo ? demo.addDefinition(input)
    : invoke<ChangeResult>('add_subagent_definition', { input });

export const removeDefinition = async (bundleName: string) =>
  browserDemo ? demo.removeDefinition(bundleName)
    : invoke<ChangeResult>('remove_subagent_definition', { bundleName });

export const setDefinitionEnabled = async (entryId: string, enabled: boolean) =>
  browserDemo ? demo.setDefinitionEnabled(entryId, enabled)
    : invoke<ChangeResult>('set_definition_enabled', { entryId, bundleName: null, enabled });

export const setDefinitionDefaultModel = async (
  targetId: string, provider: string, model: string, reasoningEffort?: string
) =>
  browserDemo ? demo.setDefinitionDefaultModel(targetId, provider, model, reasoningEffort)
    : invoke<ChangeResult>('set_definition_default_model', { targetId, provider, model, reasoningEffort });

export const selectChildModel = async (
  childSessionId: string, provider: string, model: string, reasoningEffort?: string
) =>
  browserDemo ? demo.selectChildModel(childSessionId, provider, model, reasoningEffort)
    : invoke<ModelSelection>('select_child_model', { childSessionId, provider, model, reasoningEffort });

export const interruptChild = async (childSessionId: string) =>
  browserDemo ? demo.interruptChild(childSessionId) : invoke<void>('interrupt_child', { childSessionId });

/* Fase 2 external model switch (spec §10.4). `listExternalContinuable` returns
   the ids of the live runs owned by the two continuable external providers;
   only those runs are switchable, which is what distinguishes them from the
   one-shot `claude`/`codex` lanes (their lane `kind` stays the same). */

export const listExternalContinuable = async () =>
  browserDemo ? demo.listExternalContinuable() : invoke<string[]>('list_external_continuable');

export const switchExternalModel = async (
  runId: string, provider: string, model: string, graceMs?: number
) => {
  if (browserDemo) return demo.switchExternalModel(runId, provider, model, graceMs);
  /* `grace_ms` is an `Option<u64>` on the Rust side and must stay absent (not
     null) when unset, so the bridge applies its own default grace. */
  const args: Record<string, unknown> = { runId, provider, model };
  if (graceMs !== undefined) args.graceMs = graceMs;
  return invoke<SwitchOutcome>('switch_external_model', args);
};

/* Error surface helpers. The control commands reject with a `CODE: message`
   string (spec §12.2); the UI must show that string verbatim, so the only
   thing stripped here is the `Error: ` wrapper JavaScript adds when a failure
   travels as an Error object. */

export function errorText(cause: unknown): string {
  const text = typeof cause === 'string' ? cause
    : cause instanceof Error ? cause.message
    : String(cause);
  return text.replace(/^Error:\s*/, '');
}

export function errorCode(cause: unknown): string {
  const match = /^([A-Z][A-Z_]*):\s*([\s\S]*)$/.exec(errorText(cause));
  return match ? match[1] : '';
}

export function errorMessage(cause: unknown): string {
  const match = /^([A-Z][A-Z_]*):\s*([\s\S]*)$/.exec(errorText(cause));
  return match ? match[2] : errorText(cause);
}
