import { invoke } from '@tauri-apps/api/core';
import type { PluginInstallResult, PluginInstallStatus, Settings, Snapshot, WizardState } from './types';
import * as demo from './demo';

export const browserDemo = typeof window !== 'undefined' && !('__TAURI_INTERNALS__' in window);
export const getSnapshot = async () => browserDemo ? demo.snapshot() : invoke<Snapshot>('get_snapshot');
export const getSettings = async () => browserDemo ? demo.settings() : invoke<Settings>('get_settings');
export const getWizardState = async () => browserDemo ? demo.wizard() : invoke<WizardState>('get_wizard_state');
export const updateSettings = async (patch: Partial<Settings>) => browserDemo ? demo.update(patch) : invoke<Settings>('update_settings', { patch });
export const completeWizard = async (mode: 'connected' | 'external-only') => browserDemo ? demo.update({ wizardCompleted: true, ...(mode === 'external-only' ? { includeExternal: true } : {}) }) : invoke<Settings>('complete_wizard', { mode });
export const openStateDir = async () => { if (!browserDemo) await invoke<void>('open_state_dir'); };
export const getPluginInstallStatus = async () => browserDemo ? demo.pluginInstallStatus() : invoke<PluginInstallStatus>('get_plugin_install_status');
export const installDshPlugins = async () => browserDemo ? demo.installDshPlugins() : invoke<PluginInstallResult>('install_dsh_plugins');
export const toggleDemo = demo.toggle;
