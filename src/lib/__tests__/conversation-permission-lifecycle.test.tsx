import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import React from 'react';

const native = vi.hoisted(() => ({
  disk: {} as Record<string, any>,
  loadConversationRuntimePreferences: vi.fn(async (): Promise<any> => structuredClone(native.disk)),
  saveConversationRuntimePreferences: vi.fn(async (data: any) => { native.disk = structuredClone(data); }),
  saveProviders: vi.fn(async (data: any) => data),
  saveCustomPreviews: vi.fn(async () => undefined),
  isConversationProcessActive: vi.fn(async () => false),
  claimConversationMessage: vi.fn(async () => true),
  settleConversationMessage: vi.fn(async () => undefined),
  loadSession: vi.fn(async () => []),
  listSessions: vi.fn(async () => []),
  listActiveProcesses: vi.fn(async () => []),
  startSession: vi.fn(async (_params: any) => ({ cli_session_id: 'target' })),
  trackSession: vi.fn(async () => undefined),
  setPermissionMode: vi.fn(async (_stdin: string, _mode: string): Promise<void> => undefined),
}));
vi.mock('../tauri-bridge', () => ({
  bridge: native,
  onClaudeStream: vi.fn(async () => () => undefined),
  onClaudeStderr: vi.fn(async () => () => undefined),
  onSessionExit: vi.fn(async () => () => undefined),
}));

import {
  __conversationRuntimePreferencesTesting as prefs,
  initializeConversationRuntimePreferences,
  restoreConversationRuntimePreference,
} from '../conversation-runtime-preferences';
import { deliverConversationMessage } from '../conversation-message-delivery';
import { useChatStore, type ChatMessage } from '../../stores/chatStore';
import { useSessionStore } from '../../stores/sessionStore';
import { useProviderStore, type ApiProvider } from '../../stores/providerStore';
import { setSessionModeLocal, syncSessionModeToCLI, useSettingsStore } from '../../stores/settingsStore';
import { ModeSelector } from '../../components/chat/ModeSelector';
import { PermissionCard } from '../../components/chat/PermissionCard';

const provider: ApiProvider = {
  id: 'test', name: 'Test', baseUrl: 'https://example.invalid', apiFormat: 'anthropic',
  credentialState: 'local_file', credentialHint: 'test-only', revision: 1,
  modelMappings: [{ tier: 'opus', providerModel: 'main' }, { tier: 'haiku', providerModel: 'aux' }],
  createdAt: 1, updatedAt: 1,
};

function liveTab(id: string, mode: 'ask' | 'bypass') {
  useChatStore.getState().ensureTab(id);
  useChatStore.getState().setSessionMeta(id, { stdinId: `pipe-${id}`, snapshotMode: mode });
}

describe('conversation permission lifecycle through persistence, spawn and presentation', () => {
  beforeAll(() => {
    initializeConversationRuntimePreferences();
    // SSR normally reads Zustand's initial snapshot. These fixtures represent
    // an already-hydrated desktop, so render its current store snapshots.
    vi.spyOn(React, 'useSyncExternalStore').mockImplementation((_subscribe, getSnapshot) => getSnapshot());
  });
  beforeEach(async () => {
    await prefs.flush();
    useSessionStore.setState({ selectedSessionId: null, stdinToTab: {}, runningSessions: new Set(),
      sessions: [{ id: 'target', cliResumeId: 'target', path: '/fixture/target.jsonl', project: '/fixture',
        projectDir: 'fixture', modifiedAt: 1, preview: 'Target' }],
    });
    useChatStore.setState({ tabs: new Map(), sessionCache: new Map() });
    useProviderStore.setState({ loaded: true, providers: [provider], activeProviderId: 'test',
      defaultApi: 'test', defaultMainModel: 'opus', defaultAuxiliaryModel: 'haiku' });
    setSessionModeLocal('bypass');
    useSettingsStore.setState({ selectedModel: 'opus', auxiliaryModel: 'haiku', locale: 'zh' });
    await prefs.flush();
    prefs.reset();
    native.disk = {};
    vi.clearAllMocks();
    native.setPermissionMode.mockResolvedValue(undefined);
    vi.stubGlobal('window', { __claudeStreamHandler: vi.fn(), localStorage, sessionStorage });
  });

  it('persists Bypass, restarts, wakes from a peer message, and displays the mode passed to the CLI', async () => {
    useSessionStore.setState({ selectedSessionId: 'target' });
    await restoreConversationRuntimePreference('target');
    expect(native.disk.target.sessionMode).toBe('bypass');
    // Restart clears tab snapshots and module memory. A different visible
    // conversation is Manual; it must not change the saved destination.
    prefs.reset();
    useChatStore.setState({ tabs: new Map(), sessionCache: new Map() });
    useSessionStore.setState({ selectedSessionId: 'visible' });
    setSessionModeLocal('ask');
    await prefs.flush();
    await deliverConversationMessage({ id: 'receipt', sourceId: 'visible', targetId: 'target',
      text: 'Fixture only', createdAt: 1, status: 'queued' });
    expect(native.startSession).toHaveBeenCalledWith(expect.objectContaining({
      resume_session_id: 'target', session_mode: 'bypass', permission_mode: 'bypassPermissions',
      provider_id: 'test', model: 'main', auxiliary_model: 'aux',
    }));
    expect(useChatStore.getState().getTab('target')?.sessionMeta.snapshotMode).toBe('bypass');
    expect(useSettingsStore.getState().sessionMode).toBe('ask');
    expect(useSessionStore.getState().selectedSessionId).toBe('visible');
    useSessionStore.setState({ selectedSessionId: 'target' });
    expect(renderToStaticMarkup(<ModeSelector />)).toContain('title="Bypass"');
    expect(native.setPermissionMode).not.toHaveBeenCalled();
  });

  it('restores a running Manual tab without silently changing its process to global Bypass', async () => {
    native.disk.target = { providerId: 'test', selectedModel: 'opus', auxiliaryModel: 'haiku',
      customModelId: null, sessionMode: 'bypass' };
    liveTab('target', 'ask');
    useSessionStore.setState({ selectedSessionId: 'target' });
    expect(renderToStaticMarkup(<ModeSelector />)).not.toContain('title="Bypass"');
    await restoreConversationRuntimePreference('target');
    expect(useSettingsStore.getState().sessionMode).toBe('ask');
    expect(native.setPermissionMode).not.toHaveBeenCalled();
    expect(native.disk.target.sessionMode).toBe('bypass');
  });

  it('keeps a delayed mode change bound to its original tab after rapid navigation', async () => {
    liveTab('target', 'ask');
    liveTab('visible', 'ask');
    useSessionStore.setState({ selectedSessionId: 'target' });
    let finish!: () => void;
    native.setPermissionMode.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const sync = syncSessionModeToCLI('bypass');
    useSessionStore.setState({ selectedSessionId: 'visible' });
    await vi.waitFor(() => expect(native.setPermissionMode).toHaveBeenCalledWith('pipe-target', 'bypassPermissions'));
    expect(useChatStore.getState().getTab('target')?.sessionMeta.snapshotMode).toBe('ask');
    finish();
    await sync;
    expect(useChatStore.getState().getTab('target')?.sessionMeta.snapshotMode).toBe('bypass');
    expect(useChatStore.getState().getTab('visible')?.sessionMeta.snapshotMode).toBe('ask');
  });

  it('does not relabel the runtime on a rejected control write or a replaced process', async () => {
    liveTab('target', 'ask');
    useSessionStore.setState({ selectedSessionId: 'target' });
    native.setPermissionMode.mockRejectedValueOnce(new Error('pipe unavailable'));
    await expect(syncSessionModeToCLI('bypass')).rejects.toThrow('pipe unavailable');
    expect(useChatStore.getState().getTab('target')?.sessionMeta.snapshotMode).toBe('ask');
    const sync = syncSessionModeToCLI('bypass');
    useChatStore.getState().setSessionMeta('target', { stdinId: 'new-pipe' });
    await expect(sync).rejects.toThrow('SESSION_MODE_OWNER_CHANGED');
    expect(native.setPermissionMode).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().getTab('target')?.sessionMeta.snapshotMode).toBe('ask');
  });

  it('does not let an unchanged local restore swallow the next explicit selection', async () => {
    liveTab('target', 'bypass');
    useSessionStore.setState({ selectedSessionId: 'target' });
    setSessionModeLocal('bypass');
    useSettingsStore.getState().setSessionMode('ask');
    await vi.waitFor(() => expect(native.setPermissionMode).toHaveBeenCalledWith('pipe-target', 'manual'));
    await vi.waitFor(() => expect(useChatStore.getState().getTab('target')?.sessionMeta.snapshotMode).toBe('ask'));
    await prefs.flush();
  });

  it('reapplies an explicit Bypass selection even when the global setting already says Bypass', async () => {
    liveTab('target', 'ask');
    useSessionStore.setState({ selectedSessionId: 'target' });
    useSettingsStore.getState().setSessionMode('bypass');
    await vi.waitFor(() => expect(native.setPermissionMode).toHaveBeenCalledWith('pipe-target', 'bypassPermissions'));
    await vi.waitFor(() => expect(useChatStore.getState().getTab('target')?.sessionMeta.snapshotMode).toBe('bypass'));
    await prefs.flush();
  });

  it('serializes rapid mode changes and keeps the final runtime mode', async () => {
    liveTab('target', 'ask');
    useSessionStore.setState({ selectedSessionId: 'target' });
    const first = syncSessionModeToCLI('bypass');
    const second = syncSessionModeToCLI('plan');
    await Promise.all([first, second]);
    expect(native.setPermissionMode.mock.calls).toEqual([
      ['pipe-target', 'bypassPermissions'], ['pipe-target', 'plan'],
    ]);
    expect(useChatStore.getState().getTab('target')?.sessionMeta.snapshotMode).toBe('plan');
    expect(useSettingsStore.getState().sessionMode).toBe('plan');
  });

  it.each(['resolved', 'expired'] as const)('folds %s approval history while keeping its details accessible', (interactionState) => {
    const card: ChatMessage = { id: 'request', role: 'assistant', type: 'permission',
      content: '', timestamp: 1, interactionState, permissionData: {
        requestId: 'request', toolName: 'Bash', input: { command: 'fixture-command' },
      } };
    const html = renderToStaticMarkup(<PermissionCard message={card} />);
    expect(html).toContain('data-testid="closed-permission"');
    expect(html).not.toMatch(/<details[^>]+\bopen[=> ]/);
    expect(html).toContain('fixture-command');
    expect(html).not.toContain('<button');
    expect(renderToStaticMarkup(<PermissionCard message={{ ...card, interactionState: 'pending' }} />))
      .not.toContain('data-testid="closed-permission"');
  });
});
