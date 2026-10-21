import { bridge, type ConversationRuntimePreference } from './tauri-bridge';
import { hasUsableProviderCredential, useProviderStore } from '../stores/providerStore';
import { useSessionStore } from '../stores/sessionStore';
import { useChatStore } from '../stores/chatStore';
import {
  isModelTier,
  isSessionMode,
  normalizeModelTier,
  setSessionModeLocal,
  type SessionMode,
  useSettingsStore,
} from '../stores/settingsStore';

type PreferenceMap = Record<string, ConversationRuntimePreference>;

export interface ConversationRuntimeReadiness {
  ready: boolean;
  switchedToDefault: boolean;
  defaultSummary?: string;
  reason?: 'selection_changed' | 'defaults_incomplete' | 'default_unavailable';
}

let preferences: PreferenceMap = {};
let loadPromise: Promise<void> | null = null;
let mutationQueue: Promise<void> = Promise.resolve();
let initialized = false;
let restoringDepth = 0;

function isDurableSessionId(sessionId: string): boolean {
  return !!sessionId
    && !sessionId.startsWith('draft_')
    && !sessionId.startsWith('desk_');
}

function normalizePreference(
  value: Partial<ConversationRuntimePreference> | null | undefined,
): ConversationRuntimePreference | null {
  if (!value || !isModelTier(value.selectedModel)) return null;
  const providerId = typeof value.providerId === 'string'
    ? value.providerId.trim().slice(0, 256) || null
    : null;
  const customModelId = typeof value.customModelId === 'string'
    ? value.customModelId.trim().slice(0, 256) || null
    : null;
  return {
    providerId,
    selectedModel: normalizeModelTier(value.selectedModel),
    auxiliaryModel: isModelTier(value.auxiliaryModel)
      ? normalizeModelTier(value.auxiliaryModel)
      : (useProviderStore.getState().defaultAuxiliaryModel ?? 'sonnet'),
    customModelId,
    ...(isSessionMode(value.sessionMode) ? { sessionMode: value.sessionMode } : {}),
  };
}

function normalizePreferenceMap(value: unknown): PreferenceMap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const next: PreferenceMap = {};
  for (const [rawSessionId, rawPreference] of Object.entries(value)) {
    const sessionId = rawSessionId.trim();
    if (!isDurableSessionId(sessionId)) continue;
    const preference = normalizePreference(
      rawPreference as Partial<ConversationRuntimePreference>,
    );
    if (preference) next[sessionId] = preference;
  }
  return next;
}

function captureCurrentPreference(): ConversationRuntimePreference {
  const settings = useSettingsStore.getState();
  const providerId = useProviderStore.getState().activeProviderId;
  return {
    providerId,
    selectedModel: normalizeModelTier(settings.selectedModel),
    auxiliaryModel: normalizeModelTier(settings.auxiliaryModel),
    customModelId: providerId ? null : settings.customModelId?.trim() || null,
    sessionMode: settings.sessionMode,
  };
}

function captureNewConversationPreference(): ConversationRuntimePreference {
  const providerState = useProviderStore.getState();
  return {
    providerId: providerState.defaultApi,
    selectedModel: providerState.defaultMainModel ?? 'sonnet',
    auxiliaryModel: providerState.defaultAuxiliaryModel ?? 'sonnet',
    customModelId: null,
    sessionMode: useSettingsStore.getState().sessionMode,
  };
}

function configuredDefaultPreference(): ConversationRuntimePreference | null {
  const providerState = useProviderStore.getState();
  if (
    !providerState.defaultApi
    || !providerState.defaultMainModel
    || !providerState.defaultAuxiliaryModel
  ) {
    return null;
  }
  return {
    providerId: providerState.defaultApi,
    selectedModel: providerState.defaultMainModel,
    auxiliaryModel: providerState.defaultAuxiliaryModel,
    customModelId: null,
    sessionMode: useSettingsStore.getState().sessionMode,
  };
}

function providerHasStoredCredential(providerId: string): boolean {
  const provider = useProviderStore.getState().providers.find(
    (candidate) => candidate.id === providerId,
  );
  return hasUsableProviderCredential(provider);
}

async function runtimeRouteReady(providerId: string | null): Promise<boolean> {
  return Boolean(providerId && providerHasStoredCredential(providerId));
}

function defaultRuntimeSummary(preference: ConversationRuntimePreference): string {
  const providerState = useProviderStore.getState();
  const providerName = preference.providerId
    ? providerState.providers.find((provider) => provider.id === preference.providerId)?.name
    : undefined;
  return [providerName, preference.selectedModel, preference.auxiliaryModel]
    .filter(Boolean)
    .join(' · ');
}

async function applyPreferenceToConversation(
  sessionId: string,
  preference: ConversationRuntimePreference,
): Promise<boolean> {
  if (useSessionStore.getState().selectedSessionId !== sessionId) return false;
  restoringDepth += 1;
  try {
    useProviderStore.getState().setActive(preference.providerId);
    useSettingsStore.getState().setSelectedModel(preference.selectedModel);
    useSettingsStore.getState().setAuxiliaryModel(preference.auxiliaryModel);
    useSettingsStore.getState().setCustomModelId(preference.customModelId);
  } finally {
    restoringDepth -= 1;
  }
  await rememberConversationRuntimePreference(sessionId, preference);
  await useProviderStore.getState().flushSave();
  return useSessionStore.getState().selectedSessionId === sessionId;
}

/** Apply the user's explicit default API/main/subagent triple to one conversation. */
export async function applyDefaultRuntimeToConversation(
  sessionId: string,
): Promise<ConversationRuntimeReadiness> {
  const providerState = useProviderStore.getState();
  if (!providerState.loaded) await providerState.load();
  await ensureLoaded();
  if (useSessionStore.getState().selectedSessionId !== sessionId) {
    return { ready: false, switchedToDefault: false, reason: 'selection_changed' };
  }

  const defaults = configuredDefaultPreference();
  if (!defaults) {
    return { ready: false, switchedToDefault: false, reason: 'defaults_incomplete' };
  }
  if (!(await runtimeRouteReady(defaults.providerId))) {
    return { ready: false, switchedToDefault: false, reason: 'default_unavailable' };
  }
  if (!(await applyPreferenceToConversation(sessionId, defaults))) {
    return { ready: false, switchedToDefault: false, reason: 'selection_changed' };
  }
  return {
    ready: true,
    switchedToDefault: true,
    defaultSummary: defaultRuntimeSummary(defaults),
  };
}

/**
 * Validate the route attached to the visible conversation before a new CLI
 * turn starts. An unavailable legacy/native route falls back to the user's
 * explicit default triple; no process is spawned until one route is usable.
 */
export async function ensureConversationRuntimeReady(
  sessionId: string,
): Promise<ConversationRuntimeReadiness> {
  const providerState = useProviderStore.getState();
  if (!providerState.loaded) await providerState.load();
  await ensureLoaded();
  if (useSessionStore.getState().selectedSessionId !== sessionId) {
    return { ready: false, switchedToDefault: false, reason: 'selection_changed' };
  }

  const active = captureCurrentPreference();
  if (await runtimeRouteReady(active.providerId)) {
    return { ready: true, switchedToDefault: false };
  }
  return applyDefaultRuntimeToConversation(sessionId);
}

async function ensureLoaded(): Promise<void> {
  if (loadPromise) return loadPromise;
  const attempt = bridge.loadConversationRuntimePreferences()
    .then((loaded) => {
      preferences = normalizePreferenceMap(loaded);
    })
    .catch((error) => {
      console.error('[conversation-runtime] load failed:', error);
      if (loadPromise === attempt) loadPromise = null;
      throw error;
    });
  loadPromise = attempt;
  return attempt;
}

async function persistPreferences(): Promise<void> {
  const durable: PreferenceMap = {};
  for (const [sessionId, preference] of Object.entries(preferences)) {
    if (isDurableSessionId(sessionId)) durable[sessionId] = preference;
  }
  await bridge.saveConversationRuntimePreferences(durable);
}

/** Wait for choices already queued by the UI before waking a background conversation. */
export async function getConversationRuntimePreference(
  sessionId: string,
): Promise<ConversationRuntimePreference | undefined> {
  await mutationQueue;
  await ensureLoaded();
  return preferences[sessionId] ? { ...preferences[sessionId] } : undefined;
}

/** Update only the permission choice; a background spawn must not copy the visible API/model. */
export function rememberConversationSessionMode(sessionId: string, mode: SessionMode): Promise<void> {
  mutationQueue = mutationQueue.then(async () => {
    await ensureLoaded();
    const existing = preferences[sessionId];
    if (!existing) return; // The route owner seeds a complete preference separately.
    if (existing.sessionMode === mode) return;
    preferences[sessionId] = { ...existing, sessionMode: mode };
    if (isDurableSessionId(sessionId)) await persistPreferences();
  }).catch((error) => console.error('[conversation-runtime] mode save failed:', error));
  return mutationQueue;
}

/**
 * Record the active conversation's exact provider/key route and main model.
 * Store subscriptions call this synchronously with an already-captured thread
 * id so a rapid tab switch can never assign the choice to the next thread.
 */
export function rememberConversationRuntimePreference(
  sessionId: string | null,
  preference: ConversationRuntimePreference = captureCurrentPreference(),
): Promise<void> {
  if (!sessionId || restoringDepth > 0) return Promise.resolve();
  const normalized = normalizePreference(preference);
  if (!normalized) return Promise.resolve();

  mutationQueue = mutationQueue
    .then(async () => {
      await ensureLoaded();
      preferences[sessionId] = normalized;
      if (isDurableSessionId(sessionId)) await persistPreferences();
    })
    .catch((error) => {
      console.error('[conversation-runtime] save failed:', error);
    });
  return mutationQueue;
}

/** Seed a newly-created draft once without overwriting a choice it already owns. */
function seedConversationRuntimePreference(
  sessionId: string,
  preference: ConversationRuntimePreference = captureNewConversationPreference(),
): Promise<void> {
  const normalized = normalizePreference(preference);
  if (!normalized) return Promise.resolve();
  mutationQueue = mutationQueue
    .then(async () => {
      await ensureLoaded();
      if (!preferences[sessionId]) {
        preferences[sessionId] = normalized;
        if (isDurableSessionId(sessionId)) await persistPreferences();
      }
    })
    .catch((error) => {
      console.error('[conversation-runtime] draft seed failed:', error);
    });
  return mutationQueue;
}

/** Prepare the continuation's route before selection applies draft defaults. */
export async function inheritContinuationRuntimePreference(sourceId: string, draftId: string): Promise<void> {
  await mutationQueue;
  await ensureLoaded();
  if (useSessionStore.getState().selectedSessionId !== sourceId) throw new Error('HANDOFF_SOURCE_CHANGED');
  preferences[draftId] = { ...(preferences[sourceId] ?? captureCurrentPreference()) };
}

/**
 * Restore a thread before its cached or disk transcript becomes interactive.
 * A first-seen conversation is seeded from the current global choice.
 */
export async function restoreConversationRuntimePreference(
  sessionId: string,
): Promise<boolean> {
  await mutationQueue;
  await ensureLoaded();
  const providerStore = useProviderStore.getState();
  if (!providerStore.loaded) await providerStore.load();
  if (useSessionStore.getState().selectedSessionId !== sessionId) return false;

  let preference = preferences[sessionId];
  if (!preference) {
    const creator = useSessionStore.getState().sessions.find((s) => s.id === sessionId)?.createdFromId;
    preference = { ...((creator ? preferences[creator] : undefined) ?? captureNewConversationPreference()) };
    preferences[sessionId] = preference;
    if (isDurableSessionId(sessionId)) {
      try {
        await persistPreferences();
      } catch (error) {
        console.error('[conversation-runtime] seed save failed:', error);
      }
    }
  }

  const providerAvailable = Boolean(
    preference.providerId && providerHasStoredCredential(preference.providerId),
  );
  if (!providerAvailable) {
    const configuredDefault = configuredDefaultPreference();
    if (
      configuredDefault?.providerId
      && providerHasStoredCredential(configuredDefault.providerId)
    ) {
      preference = { ...configuredDefault, sessionMode: preference.sessionMode ?? configuredDefault.sessionMode };
      preferences[sessionId] = preference;
      if (isDurableSessionId(sessionId)) {
        try {
          await persistPreferences();
        } catch (error) {
          console.error('[conversation-runtime] provider fallback save failed:', error);
        }
      }
    }
  }

  restoringDepth += 1;
  try {
    useProviderStore.getState().setActive(preference.providerId);
    useSettingsStore.getState().setSelectedModel(preference.selectedModel);
    useSettingsStore.getState().setAuxiliaryModel(preference.auxiliaryModel);
    useSettingsStore.getState().setCustomModelId(
      preference.providerId ? null : preference.customModelId,
    );
    const meta = useChatStore.getState().getTab(sessionId)?.sessionMeta;
    // Focusing a running tab only restores its controls. It must never send a
    // mode-change request to that process (or to the previously selected tab).
    setSessionModeLocal(
      (meta?.stdinId ? meta.snapshotMode : undefined)
        ?? preference.sessionMode ?? useSettingsStore.getState().sessionMode,
    );
  } finally {
    restoringDepth -= 1;
  }
  return useSessionStore.getState().selectedSessionId === sessionId;
}

/** Carry an in-memory draft choice onto Claude's durable session UUID. */
export function moveConversationRuntimePreference(
  oldSessionId: string,
  newSessionId: string,
): Promise<void> {
  mutationQueue = mutationQueue
    .then(async () => {
      await ensureLoaded();
      const preference = preferences[oldSessionId] ?? (
        useSessionStore.getState().selectedSessionId === newSessionId
          ? captureCurrentPreference()
          : undefined
      );
      delete preferences[oldSessionId];
      if (preference) preferences[newSessionId] = preference;
      if (preference && isDurableSessionId(newSessionId)) await persistPreferences();
    })
    .catch((error) => {
      console.error('[conversation-runtime] draft promotion save failed:', error);
    });
  return mutationQueue;
}

/** Remove both the in-process route and its durable metadata entry. */
export function forgetConversationRuntimePreference(sessionId: string): Promise<void> {
  mutationQueue = mutationQueue
    .then(async () => {
      await ensureLoaded();
      delete preferences[sessionId];
      if (isDurableSessionId(sessionId)) await persistPreferences();
    })
    .catch((error) => {
      console.error('[conversation-runtime] delete cleanup failed:', error);
    });
  return mutationQueue;
}

/**
 * Start exact-change tracking once. Provider hydration is ignored; later
 * provider/model mutations are explicit choices for the currently selected
 * conversation.
 */
export function initializeConversationRuntimePreferences(): void {
  if (initialized) return;
  initialized = true;
  void ensureLoaded().catch(() => {
    // The next restore or mutation retries. Never treat a failed read as an
    // authoritative empty map, because that could erase durable preferences.
  });

  useSessionStore.subscribe((state, previous) => {
    const selected = state.sessions.find((s) => s.id === state.selectedSessionId);
    if (!state.selectedSessionId || state.selectedSessionId === previous.selectedSessionId
      || !(state.selectedSessionId.startsWith('draft_') || (selected?.path === '' && !selected.cliResumeId))
      || selected?.createdFromId) return;
    const inherited = preferences[state.selectedSessionId];
    const preference = inherited ?? captureNewConversationPreference();
    const defaults = useProviderStore.getState();
    if (inherited || (defaults.defaultApi && defaults.defaultMainModel && defaults.defaultAuxiliaryModel)) {
      restoringDepth += 1;
      try {
        useProviderStore.getState().setActive(preference.providerId);
        useSettingsStore.getState().setSelectedModel(preference.selectedModel);
        useSettingsStore.getState().setAuxiliaryModel(preference.auxiliaryModel);
        useSettingsStore.getState().setCustomModelId(preference.customModelId);
        if (preference.sessionMode) setSessionModeLocal(preference.sessionMode);
      } finally {
        restoringDepth -= 1;
      }
    } else {
      useSettingsStore.getState().openSettings('provider');
    }
    void seedConversationRuntimePreference(state.selectedSessionId, preference);
  });

  useSettingsStore.subscribe((state, previous) => {
    if (
      state.selectedModel === previous.selectedModel
      && state.auxiliaryModel === previous.auxiliaryModel
      && state.customModelId === previous.customModelId
      && state.sessionMode === previous.sessionMode
    ) return;
    const sessionId = useSessionStore.getState().selectedSessionId;
    void rememberConversationRuntimePreference(sessionId, captureCurrentPreference());
  });

  useProviderStore.subscribe((state, previous) => {
    if (state.activeProviderId === previous.activeProviderId) return;
    if (!previous.loaded && state.loaded) return;
    const sessionId = useSessionStore.getState().selectedSessionId;
    void rememberConversationRuntimePreference(sessionId, captureCurrentPreference());
  });
}

export const __conversationRuntimePreferencesTesting = {
  reset: () => {
    preferences = {};
    loadPromise = null;
    mutationQueue = Promise.resolve();
    restoringDepth = 0;
  },
  flush: async () => {
    await mutationQueue;
  },
  load: async () => {
    await ensureLoaded();
  },
  snapshot: () => ({ ...preferences }),
};
