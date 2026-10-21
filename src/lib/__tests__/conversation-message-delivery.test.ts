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
import { deliverConversationMessage, peerMessageText, targetCanReceive } from '../conversation-message-delivery';
import { __conversationRuntimePreferencesTesting } from '../conversation-runtime-preferences';
import { useSettingsStore } from '../../stores/settingsStore';

const message: ConversationMessage = {
  id: 'receipt', sourceId: 'source', targetId: 'target', text: 'Review this finding',
  status: 'queued', createdAt: 1,
};

describe('peer conversation delivery', () => {
  it('authorizes a scoped return and marks return messages as not requesting another reply', () => {
    const task = peerMessageText(message);
    expect(task).toContain('blackbox_host.reply_message');
    expect(task).toContain('message_id=receipt');
    expect(task).toContain('without another human approval');
    expect(task).not.toContain('or authorize an automatic reply');
    const reply = peerMessageText({ ...message, id: 'return', inReplyTo: 'receipt' });
    expect(reply).toContain('reply to message receipt');
    expect(reply).toContain('No acknowledgement or automatic reply is requested');
    expect(reply).not.toContain('blackbox_host.reply_message');
  });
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

  it('waits for a running destination that is not ready to accept steering', async () => {
    useChatStore.getState().ensureTab('target');
    useChatStore.getState().setSessionStatus('target', 'running');
    await deliverConversationMessage(message);
    expect(api.claimConversationMessage).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(api.sendStdin).not.toHaveBeenCalled();
  });

  it('defaults to steering a running target without resetting its turn or draining queued human messages', async () => {
    const store = useChatStore.getState();
    store.ensureTab('target');
    store.setSessionStatus('target', 'running');
    store.setSessionMeta('target', { stdinId: 'target-pipe', stdinReady: true, turnStartTime: 42,
      activeTurnInput: 'Original task', contextInputTokens: 1234 });
    store.addMessage('target', { id: 'earlier', role: 'assistant', type: 'text', content: 'Earlier answer', timestamp: 1 });
    store.addPendingMessage('target', 'Human follow-up');
    await deliverConversationMessage(message);
    expect(api.sendStdin).toHaveBeenCalledExactlyOnceWith('target-pipe', peerMessageText(message));
    expect(spawn).not.toHaveBeenCalled();
    expect(store.getTab('target')).toMatchObject({ sessionStatus: 'running',
      sessionMeta: { turnStartTime: 42, activeTurnInput: 'Original task', contextInputTokens: 1234 } });
    expect(store.getTab('target')?.messages[0]?.id).toBe('earlier');
    expect(store.getTab('target')?.messages.slice(-1)[0]).toMatchObject({ isSteer: true, steerState: 'sent' });
    expect(store.getTab('target')?.pendingUserMessages).toHaveLength(1);
    expect(useSessionStore.getState().selectedSessionId).toBe('visible');
    expect(api.settleConversationMessage).toHaveBeenCalledWith('receipt', 'delivered', undefined, 'steered');
  });

  it('steers a correlated result back while its source is still running', async () => {
    const store = useChatStore.getState();
    store.ensureTab('target'); store.setSessionStatus('target', 'running');
    store.setSessionMeta('target', { stdinId: 'source-pipe', stdinReady: true, activeTurnInput: 'Original user task' });
    const reply = { ...message, inReplyTo: 'original-request', text: 'Completed the requested review' };
    await deliverConversationMessage(reply);
    expect(api.sendStdin).toHaveBeenCalledExactlyOnceWith('source-pipe', peerMessageText(reply));
    expect(api.settleConversationMessage).toHaveBeenCalledWith('receipt', 'delivered', undefined, 'steered');
    expect(store.getTab('target')?.sessionMeta.activeTurnInput).toBe('Original user task');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('keeps explicit queue mode waiting until the current turn ends', async () => {
    const store = useChatStore.getState();
    store.ensureTab('target'); store.setSessionStatus('target', 'running');
    store.setSessionMeta('target', { stdinId: 'target-pipe', stdinReady: true });
    await deliverConversationMessage({ ...message, deliveryMode: 'queue' });
    expect(api.claimConversationMessage).not.toHaveBeenCalled();
    store.setSessionStatus('target', 'completed');
    await deliverConversationMessage({ ...message, deliveryMode: 'queue' });
    expect(api.sendStdin).toHaveBeenCalledTimes(1);
    expect(api.settleConversationMessage).toHaveBeenCalledWith('receipt', 'delivered', undefined, 'sent');
    expect(store.getTab('target')?.messages.slice(-1)[0]?.isSteer).toBeUndefined();
  });

  it('holds steering through compaction, hydration and command responses', () => {
    const store = useChatStore.getState(); store.ensureTab('target');
    store.setSessionStatus('target', 'running');
    store.setSessionMeta('target', { stdinId: 'target-pipe', stdinReady: true });
    expect(targetCanReceive(store.getTab('target'))).toBe(true);
    for (const patch of [
      { compaction: { phase: 'compacting' as const, startedAt: 1, lastSignalAt: 1 } },
      { hydratingFromDisk: true }, { pendingCommandMsgId: 'compact' },
    ]) {
      store.setSessionMeta('target', patch);
      expect(targetCanReceive(store.getTab('target'))).toBe(false);
      store.setSessionMeta('target', { compaction: undefined, hydratingFromDisk: false, pendingCommandMsgId: undefined });
    }
    for (const status of ['stopping', 'reconnecting'] as const) {
      store.setSessionStatus('target', status);
      expect(targetCanReceive(store.getTab('target'))).toBe(false);
    }
  });

  it('starts an empty conversation with its registered UUID and inherits the creator preference', async () => {
    useSessionStore.setState({ sessions: [{ id: 'new-target', cliResumeId: null, path: '',
      project: '/isolated/new', projectDir: 'new', modifiedAt: 1, preview: 'New target', createdFromId: 'target' }] });
    await deliverConversationMessage({ ...message, targetId: 'new-target' });
    expect(api.loadSession).not.toHaveBeenCalled();
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'target-api', selectedModel: 'opus' }));
    const params = spawn.mock.calls[0][0].sessionParams;
    expect(params).toMatchObject({ new_session_id: 'new-target', cwd: '/isolated/new' });
    expect(params.resume_session_id).toBeUndefined();
    expect(useSessionStore.getState().selectedSessionId).toBe('visible');
    expect(api.settleConversationMessage).toHaveBeenCalledWith('receipt', 'delivered', undefined, 'started');
  });

  it('refreshes a stale empty draft before launch when the native transcript already exists', async () => {
    const native = useSessionStore.getState().sessions[0];
    useSessionStore.setState({ sessions: [{ ...native, path: '', cliResumeId: null }] });
    api.listSessions.mockResolvedValueOnce([native] as any);
    await deliverConversationMessage(message);
    expect(spawn.mock.calls[0][0].sessionParams.resume_session_id).toBe('target');
    expect(spawn.mock.calls[0][0].sessionParams.new_session_id).toBeUndefined();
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
    expect(api.settleConversationMessage).toHaveBeenCalledWith('receipt', 'delivered', undefined, 'resumed');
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
