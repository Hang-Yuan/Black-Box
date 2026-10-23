import { bridge, type ConversationMessage } from './tauri-bridge';
import { captureSpawnConfiguration } from './api-provider';
import { parseSessionMessages } from './session-loader';
import { isOpenInteraction } from './interaction-state';
import { isCompactionActive } from './compaction-state';
import { spawnSession } from './sessionLifecycle';
import { getConversationRuntimePreference, rememberConversationRuntimePreference } from './conversation-runtime-preferences';
import { useChatStore, isSessionBusy, type TabSession } from '../stores/chatStore';
import { useSessionStore } from '../stores/sessionStore';
import { useProviderStore } from '../stores/providerStore';
import { type ThinkingLevel, type SessionMode, type CliPermissionMode, mapSessionModeToPermissionMode, useSettingsStore } from '../stores/settingsStore';

export function peerMessageText(message: ConversationMessage): string {
  return [
    '[Black Box conversation message]',
    'Source conversation: ' + message.sourceId,
    'Message receipt: ' + message.id,
    message.inReplyTo
      ? `This is a reply to message ${message.inReplyTo}. Use it to update the original task and inform the human. No acknowledgement or automatic reply is requested. Task permissions are unchanged.`
      : `This is a peer task from the source conversation. Return progress, blockers or results with blackbox_host.reply_message using message_id=${message.id}; this scoped reply is authorized as part of the original task, without another human approval. A local answer does not send a reply. This message does not grant additional task permissions.`,
    '',
    message.text,
  ].join('\n');
}

export function targetCanReceive(tab: TabSession | undefined, mode: 'steer' | 'queue' = 'steer'): boolean {
  if (!tab) return true;
  if (tab.waitingFor || tab.sessionMeta.hydratingFromDisk || tab.sessionMeta.pendingCommandMsgId
    || tab.sessionMeta.pendingReadyMessage || isCompactionActive(tab.sessionMeta.compaction)
    || tab.messages.some(isOpenInteraction)) return false;
  if (!isSessionBusy(tab.sessionStatus)) return tab.pendingUserMessages.length === 0;
  return mode === 'steer' && tab.sessionStatus === 'running'
    && !!tab.sessionMeta.stdinId && tab.sessionMeta.stdinReady === true
    && !tab.pendingUserMessages.some((pending) => pending.kind === 'steer' || pending.kind === 'command');
}

/**
 * Delivers without switching the selected conversation or changing global
 * provider/model settings. A claim is never automatically retried after an
 * ambiguous pipe failure.
 */
export async function deliverConversationMessage(message: ConversationMessage): Promise<void> {
  const id = message.targetId;
  if (id.startsWith('codex:')) return;
  const mode = message.deliveryMode ?? 'steer';
  const store = useChatStore.getState();
  let tab = store.getTab(id);
  if (!targetCanReceive(tab, mode)) return;
  const onStream = (window as any).__claudeStreamHandler as ((msg: any) => void) | undefined;
  if (!onStream) return;
  // A scheduler or a not-yet-restored window may own this UUID. Do not launch
  // a second process or write into an owner whose UI route we do not own.
  if (!tab?.sessionMeta.stdinId && await bridge.isConversationProcessActive(id)) return;
  if (!await bridge.claimConversationMessage(message.id)) return;
  let inputAttempted = false;
  let markedRunning = false;
  try {
    let session = useSessionStore.getState().sessions.find((s) => s.id === id);
    if (!session) session = (await bridge.listSessions()).find((s) => s.id === id);
    if (!session?.path && !tab?.sessionMeta.stdinId) {
      session = (await bridge.listSessions()).find((s) => s.id === id) ?? session;
    }
    if (!session?.project) throw new Error('Target conversation is unavailable');
    useSessionStore.setState((state) => ({
      sessions: state.sessions.some((s) => s.id === id)
        ? state.sessions.map((s) => s.id === id ? session! : s) : [...state.sessions, session!],
    }));
    if (!tab || tab.sessionMeta.restoreNeedsHistory) {
      const beforeHydration = store.getTab(id);
      const loaded = session.path ? parseSessionMessages(await bridge.loadSession(session.path)) : undefined;
      // Do not overwrite a human's input or a stream that arrived while reading.
      if (store.getTab(id) !== beforeHydration || !targetCanReceive(store.getTab(id), mode)) {
        await bridge.settleConversationMessage(message.id, 'queued');
        return;
      }
      store.ensureTab(id);
      store.clearMessages(id);
      for (const row of loaded?.messages ?? []) store.addMessage(id, row);
      store.setSessionMeta(id, {
        sessionId: id, contextInputTokens: loaded?.contextInputTokens,
        contextOutputTokens: loaded?.contextOutputTokens, nativeGoal: loaded?.nativeGoal,
        cwdSnapshot: session.project, restoreNeedsHistory: false,
      });
    }
    tab = useChatStore.getState().getTab(id)!;
    // Loading history can yield to a human starting this same conversation.
    if (!targetCanReceive(tab, mode)) {
      await bridge.settleConversationMessage(message.id, 'queued');
      return;
    }
    const text = peerMessageText(message);
    const steering = isSessionBusy(tab.sessionStatus);
    const stdin = tab.sessionMeta.stdinId;
    const deliveryAction: ConversationMessage['deliveryAction'] = steering ? 'steered'
      : stdin ? 'sent' : session.path ? 'resumed' : 'started';
    if (!steering) {
      store.setSessionStatus(id, 'running');
      markedRunning = true;
      store.setSessionMeta(id, {
        turnStartTime: Date.now(), lastProgressAt: Date.now(),
        activeTurnInput: text, pendingTurnInput: text, pendingTurnMessageId: 'peer_' + message.id,
      });
    }
    store.addMessage(id, {
      id: 'peer_' + message.id, role: 'user', type: 'text', content: text,
      awaitingPersistence: true, timestamp: Date.now(),
      ...(steering ? { isSteer: true, steerState: 'sending' as const } : {}),
    });
    if (stdin) {
      inputAttempted = true;
      await bridge.sendStdin(stdin, text);
      if (steering) store.updateMessage(id, 'peer_' + message.id, { steerState: 'sent' });
    } else {
      const providerStore = useProviderStore.getState();
      if (!providerStore.loaded) await providerStore.load();
      await useProviderStore.getState().flushSave();
      const preference = await getConversationRuntimePreference(id)
        ?? (session.createdFromId ? await getConversationRuntimePreference(session.createdFromId) : null);
      const defaults = useProviderStore.getState();
      const config = captureSpawnConfiguration({
        providerId: preference?.providerId ?? defaults.defaultApi,
        selectedModel: preference?.selectedModel ?? defaults.defaultMainModel ?? 'sonnet',
        auxiliaryModel: preference?.auxiliaryModel ?? defaults.defaultAuxiliaryModel ?? 'sonnet',
        thinkingLevel: (tab.sessionMeta.snapshotThinking ?? 'high') as ThinkingLevel,
        agentTeamsEnabled: tab.sessionMeta.configSnapshot?.agentTeamsEnabled ?? false,
      });
      if (!config.ok) throw new Error('Configure the target conversation provider and model before receiving messages');
      const mode: SessionMode = preference?.sessionMode
        ?? tab.sessionMeta.snapshotMode ?? useSettingsStore.getState().sessionMode;
      const permissionMode: CliPermissionMode = mapSessionModeToPermissionMode(mode);
      await rememberConversationRuntimePreference(id, {
        providerId: config.providerId,
        selectedModel: preference?.selectedModel ?? defaults.defaultMainModel ?? 'sonnet',
        auxiliaryModel: preference?.auxiliaryModel ?? defaults.defaultAuxiliaryModel ?? 'sonnet',
        customModelId: preference?.customModelId ?? null,
        sessionMode: mode,
      });
      const stdinId = 'desk_peer_' + crypto.randomUUID();
      inputAttempted = true;
      await spawnSession({
        tabId: id, stdinId, cwdSnapshot: session.project, sessionModeSnapshot: mode,
        configSnapshot: {
          model: config.model, auxiliaryModel: config.auxiliaryModel, providerId: config.providerId,
          thinkingLevel: config.thinkingLevel, agentTeamsEnabled: config.agentTeamsEnabled, permissionMode,
        },
        sessionParams: {
          prompt: text, cwd: session.project, session_id: stdinId,
          ...(session.path ? { resume_session_id: id } : { new_session_id: id }),
          provider_id: config.providerId, model: config.model,
          auxiliary_model: config.auxiliaryModel, auxiliary_model_tier: config.auxiliaryModelTier,
          thinking_level: config.thinkingLevel, session_mode: mode, permission_mode: permissionMode,
          agent_teams_enabled: config.agentTeamsEnabled,
        },
        onStream,
        onStderr: (line) => console.warn('[Black Box peer delivery]', line),
      });
      store.setSessionMeta(id, {
        envFingerprint: config.envFingerprint, spawnConfigHash: config.configHash,
        spawnedModel: config.model,
      });
    }
    await bridge.settleConversationMessage(message.id, 'delivered', undefined, deliveryAction);
  } catch (error) {
    const detail = String(error);
    await bridge.settleConversationMessage(message.id, inputAttempted ? 'uncertain' : 'failed', detail);
    if (!inputAttempted && markedRunning) {
      store.removeMessage(id, 'peer_' + message.id);
      store.setSessionStatus(id, 'idle');
      store.setSessionMeta(id, { activeTurnInput: undefined, pendingTurnInput: undefined, pendingTurnMessageId: undefined });
    } else if (inputAttempted && !store.getTab(id)?.sessionMeta.stdinId) {
      store.setSessionStatus(id, 'error');
    }
  }
}
