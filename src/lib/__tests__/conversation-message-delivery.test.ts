import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationMessage } from '../tauri-bridge';

const api = vi.hoisted(() => ({
  isConversationProcessActive: vi.fn(async () => false),
  claimConversationMessage: vi.fn(async () => true),
  settleConversationMessage: vi.fn(async () => undefined),
  listSessions: vi.fn(async () => []),
  loadSession: vi.fn(async () => []),
  loadConversationRuntimePreferences: vi.fn(async () => ({
    target: { providerId: 'target-api', selectedModel: 'opus', auxiliaryModel: 'haiku', customModelId: null },
  })),
  saveConversationRuntimePreferences: vi.fn(async () => undefined),
  sendStdin: vi.fn(async () => undefined),
  saveCustomPreviews: vi.fn(async () => undefined),
}));
const capture = vi.hoisted(() => vi.fn((selection: any) => ({
  ok: true, providerId: selection.providerId, model: 'target-main', auxiliaryModel: 'target-aux',
  auxiliaryModelTier: selection.auxiliaryModel, thinkingLevel: selection.thinkingLevel,
  agentTeamsEnabled: false, envFingerprint: 'target-fingerprint', configHash: 'target-hash',
})));
const spawn = vi.hoisted(() => vi.fn(async (_params: any) => ({})));
vi.mock('../tauri-bridge', () => ({ bridge: api }));
vi.mock('../sessionLifecycle', () => ({ spawnSession: spawn }));
vi.mock('../api-provider', () => ({ captureSpawnConfiguration: capture }));
vi.mock('../session-loader', () => ({ parseSessionMessages: () => ({ messages: [], agents: [] }) }));
vi.mock('../../stores/providerStore', () => ({
  useProviderStore: { getState: () => ({
    loaded: true, activeProviderId: 'visible-api', defaultApi: 'default-api',
    defaultMainModel: 'sonnet', defaultAuxiliaryModel: 'haiku', flushSave: async () => undefined,
  }) },
}));
import { useChatStore } from '../../stores/chatStore';
import { useSessionStore } from '../../stores/sessionStore';
import { deliverConversationMessage, peerMessageText } from '../conversation-message-delivery';
import { __conversationRuntimePreferencesTesting } from '../conversation-runtime-preferences';
import { useSettingsStore } from '../../stores/settingsStore';

const message: ConversationMessage = {
  id: 'receipt', sourceId: 'source', targetId: 'target', text: 'Review this finding',
  status: 'queued', createdAt: 1,
};

describe('peer conversation delivery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __conversationRuntimePreferencesTesting.reset();
    api.isConversationProcessActive.mockResolvedValue(false);
    api.claimConversationMessage.mockResolvedValue(true);
    api.sendStdin.mockResolvedValue(undefined);
    vi.stubGlobal('window', { __claudeStreamHandler: vi.fn() });
    useChatStore.setState({ tabs: new Map(), sessionCache: new Map() });
    useSessionStore.setState({
      selectedSessionId: 'visible', runningSessions: new Set(), stdinToTab: {},
      sessions: [{
        id: 'target', cliResumeId: 'target', path: '/isolated/target.jsonl',
        project: '/isolated/target', projectDir: 'target', modifiedAt: 1, preview: 'Target',
      }],
    });
    useSettingsStore.setState({ sessionMode: 'bypass' });
  });

  it('waits for a busy destination without claiming or interrupting it', async () => {
    useChatStore.getState().ensureTab('target');
    useChatStore.getState().setSessionStatus('target', 'running');
    await deliverConversationMessage(message);
    expect(api.claimConversationMessage).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(api.sendStdin).not.toHaveBeenCalled();
  });

  it.each(['question', 'permission', 'plan_review'] as const)(
    'delivers after an expired %s while retaining unanswered history',
    async (type) => {
      const store = useChatStore.getState();
      store.ensureTab('target');
      store.setSessionMeta('target', { stdinId: 'target-pipe', stdinReady: true });
      store.addMessage('target', { id: 'old-request', type, role: 'assistant',
        content: '', timestamp: 1, resolved: false, interactionState: 'expired' });
      await deliverConversationMessage(message);
      expect(api.sendStdin).toHaveBeenCalledWith('target-pipe', peerMessageText(message));
      expect(store.getTab('target')?.messages[0]).toMatchObject({ resolved: false, interactionState: 'expired' });
    },
  );

  it.each(['pending', 'sending', 'failed'] as const)(
    'keeps a current %s interaction blocking delivery', async (interactionState) => {
      useChatStore.getState().ensureTab('target');
      useChatStore.getState().addMessage('target', { id: 'live-request', type: 'question',
        role: 'assistant', content: '', timestamp: 1, resolved: false, interactionState });
      await deliverConversationMessage(message);
      expect(api.claimConversationMessage).not.toHaveBeenCalled();
    },
  );

  it('does not contend with a scheduler or another runtime owner', async () => {
    api.isConversationProcessActive.mockResolvedValue(true);
    await deliverConversationMessage(message);
    expect(api.claimConversationMessage).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('resumes a closed destination with its own provider, UUID and working directory', async () => {
    await deliverConversationMessage(message);
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'target-api', selectedModel: 'opus', auxiliaryModel: 'haiku',
    }));
    expect(spawn).toHaveBeenCalledWith(expect.objectContaining({
      tabId: 'target', cwdSnapshot: '/isolated/target',
      sessionParams: expect.objectContaining({
        resume_session_id: 'target', provider_id: 'target-api', model: 'target-main',
        permission_mode: 'bypassPermissions',
      }),
    }));
    expect(useSessionStore.getState().selectedSessionId).toBe('visible');
    expect(useChatStore.getState().getTab('target')?.messages.slice(-1)[0]?.content)
      .toBe(peerMessageText(message));
    expect(api.settleConversationMessage).toHaveBeenCalledWith('receipt', 'delivered');
  });

  it.each([
    ['bypass', 'bypassPermissions'], ['ask', 'manual'], ['plan', 'plan'],
    ['code', 'acceptEdits'], ['auto', 'auto'],
  ] as const)('restores the destination’s saved %s mode independently of the visible tab', async (sessionMode, permissionMode) => {
    api.loadConversationRuntimePreferences.mockResolvedValueOnce({
      target: { providerId: 'target-api', selectedModel: 'opus', auxiliaryModel: 'haiku',
        customModelId: null, sessionMode },
    } as any);
    useSettingsStore.setState({ sessionMode: sessionMode === 'bypass' ? 'ask' : 'bypass' });
    await deliverConversationMessage(message);
    expect(spawn).toHaveBeenCalledWith(expect.objectContaining({
      sessionModeSnapshot: sessionMode,
      configSnapshot: expect.objectContaining({ permissionMode }),
      sessionParams: expect.objectContaining({ session_mode: sessionMode, permission_mode: permissionMode }),
    }));
    expect(api.saveConversationRuntimePreferences).toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ sessionMode }) }),
    );
    expect(useSettingsStore.getState().sessionMode).toBe(sessionMode === 'bypass' ? 'ask' : 'bypass');
  });

  it('uses the retained target mode for legacy metadata before consulting the global default', async () => {
    useChatStore.getState().ensureTab('target');
    useChatStore.getState().setSessionMeta('target', { snapshotMode: 'plan' });
    await deliverConversationMessage(message);
    expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ sessionModeSnapshot: 'plan' }));
  });

  it('reuses an idle input route and leaves its runtime configuration untouched', async () => {
    useChatStore.getState().ensureTab('target');
    useChatStore.getState().setSessionMeta('target', { stdinId: 'target-pipe', stdinReady: true });
    await deliverConversationMessage(message);
    expect(api.sendStdin).toHaveBeenCalledWith('target-pipe', peerMessageText(message));
    expect(capture).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('does not replay an input with an uncertain pipe outcome', async () => {
    useChatStore.getState().ensureTab('target');
    useChatStore.getState().setSessionMeta('target', { stdinId: 'target-pipe' });
    api.sendStdin.mockRejectedValueOnce(new Error('broken pipe'));
    await deliverConversationMessage(message);
    expect(api.sendStdin).toHaveBeenCalledTimes(1);
    expect(spawn).not.toHaveBeenCalled();
    expect(api.settleConversationMessage).toHaveBeenCalledWith('receipt', 'uncertain', expect.stringContaining('broken pipe'));
  });

  it('does not send a receipt already claimed by another dispatcher', async () => {
    api.claimConversationMessage.mockResolvedValue(false);
    await deliverConversationMessage(message);
    expect(spawn).not.toHaveBeenCalled();
    expect(api.settleConversationMessage).not.toHaveBeenCalled();
  });

  it('requeues if a human starts the destination while history loads', async () => {
    api.loadSession.mockImplementationOnce(async () => {
      useChatStore.getState().ensureTab('target');
      useChatStore.getState().setSessionStatus('target', 'running');
      useChatStore.getState().addMessage('target', {
        id: 'human', role: 'user', type: 'text', content: 'Human input', timestamp: 1,
      });
      return [];
    });
    await deliverConversationMessage(message);
    expect(spawn).not.toHaveBeenCalled();
    expect(api.settleConversationMessage).toHaveBeenCalledWith('receipt', 'queued');
    expect(useChatStore.getState().getTab('target')?.messages[0]?.content).toBe('Human input');
    expect(useChatStore.getState().getTab('target')?.sessionStatus).toBe('running');
  });
});
