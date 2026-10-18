import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONVERSATION_READ_KEY, createConversationReadStore, hasUnreadReply, useConversationReadStore } from '../../stores/conversationReadStore';
import { isReplyVisible, isUnreadReplyCandidate, startConversationUnreadTracking } from '../conversation-unread';
import { useChatStore, type ChatMessage } from '../../stores/chatStore';
import { useSessionStore } from '../../stores/sessionStore';
import { bridge } from '../tauri-bridge';

const reply = (id: string, at: number) => ({ id, at });
const message = (id: string, overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  id, role: 'assistant', type: 'text', content: 'A public final answer', timestamp: 2_000,
  isFinalResponse: true, presentation: 'answer', ...overrides,
});
let stop: (() => void) | undefined;
beforeEach(() => {
  localStorage.clear();
  useChatStore.setState({ tabs: new Map(), sessionCache: new Map() });
  useConversationReadStore.setState({ entries: {}, activatedAt: 1_000 });
  vi.stubGlobal('window', {});
});
afterEach(() => { stop?.(); stop = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('durable conversation unread receipts', () => {
  it('baselines old history on upgrade while recognizing new replies on first load', () => {
    const store = createConversationReadStore(localStorage, 1_000);
    store.getState().observeSessions([
      { id: 'old', latestReply: reply('before-upgrade', 900) },
      { id: 'new', latestReply: reply('new-reply', 1_100) },
      { id: 'empty', latestReply: null },
    ]);
    expect(hasUnreadReply(store.getState().entries.old)).toBe(false);
    expect(hasUnreadReply(store.getState().entries.new)).toBe(true);
    store.getState().observeSessions([{ id: 'empty', latestReply: reply('first', 1_200) }]);
    expect(hasUnreadReply(store.getState().entries.empty)).toBe(true);
  });

  it('preserves unread and read state over restart, and catches replies while offline', () => {
    const first = createConversationReadStore(localStorage, 1_000);
    first.getState().observeReply('a', reply('a1', 1_200));
    first.getState().observeReply('b', reply('b1', 1_300));
    first.getState().markRead('b', 'b1');
    const restarted = createConversationReadStore(localStorage, 2_000);
    restarted.getState().observeSessions([
      { id: 'a', latestReply: reply('a1', 1_200) },
      { id: 'b', latestReply: reply('b1', 1_300) },
      { id: 'offline', latestReply: reply('c1', 1_800) },
    ]);
    expect(hasUnreadReply(restarted.getState().entries.a)).toBe(true);
    expect(hasUnreadReply(restarted.getState().entries.b)).toBe(false);
    expect(hasUnreadReply(restarted.getState().entries.offline)).toBe(true);
    restarted.getState().observeSessions([{ id: 'b', latestReply: reply('b2', 1_900) }]);
    expect(hasUnreadReply(restarted.getState().entries.b)).toBe(true);
  });

  it('does not let stale disk snapshots, duplicate finals or old view callbacks consume new replies', () => {
    const store = createConversationReadStore(localStorage, 1_000);
    store.getState().observeReply('a', reply('new', 2_000));
    store.getState().markRead('a', 'old');
    store.getState().observeSessions([{ id: 'a', latestReply: reply('old', 1_200) }]);
    expect(store.getState().entries.a.latest?.id).toBe('new');
    expect(hasUnreadReply(store.getState().entries.a)).toBe(true);
    store.getState().markRead('a', 'new');
    store.getState().observeReply('a', reply('new', 2_100));
    store.getState().observeSessions([{ id: 'a', latestReply: reply('new', 1_999) }]);
    expect(hasUnreadReply(store.getState().entries.a)).toBe(false);
  });

  it('moves read state with a draft identity without losing unread', () => {
    const store = createConversationReadStore(localStorage, 1_000);
    store.getState().observeReply('draft_1', reply('answer', 2_000));
    store.getState().replaceSessionId('draft_1', 'native-session');
    expect(store.getState().entries.draft_1).toBeUndefined();
    expect(hasUnreadReply(store.getState().entries['native-session'])).toBe(true);
    store.getState().markRead('native-session', 'answer');
    store.getState().replaceSessionId('native-session', 'new-id');
    expect(hasUnreadReply(store.getState().entries['new-id'])).toBe(false);
  });

  it('ignores unavailable metadata and malformed persisted entries', () => {
    localStorage.setItem(CONVERSATION_READ_KEY, JSON.stringify({ version: 1, activatedAt: 100, entries: {
      broken: { latest: { id: 3 }, readId: null }, valid: { latest: reply('ok', 500), readId: null },
    } }));
    const store = createConversationReadStore(localStorage, 1_000);
    store.getState().observeSessions([{ id: 'valid' }, { id: 'unknown' }]);
    expect(Object.keys(store.getState().entries)).toEqual(['valid']);
    expect(hasUnreadReply(store.getState().entries.valid)).toBe(true);
  });

  it('receives native cursors from the actual session refresh path', async () => {
    vi.spyOn(bridge, 'listSessions').mockResolvedValue([{
      id: 'native', path: '/tmp/unread.jsonl', project: '/workspace', projectDir: '-workspace',
      cliResumeId: 'native', preview: 'Test', modifiedAt: 10, latestReply: reply('answer', Date.now() + 1_000),
    }]);
    await useSessionStore.getState().fetchSessions();
    expect(hasUnreadReply(useConversationReadStore.getState().entries.native)).toBe(true);
  });
});

describe('live answers and reading visibility', () => {
  it('tracks a background tab and a final upgrade without relying on process exit', () => {
    stop = startConversationUnreadTracking();
    const chat = useChatStore.getState();
    chat.ensureTab('background');
    chat.addMessage('background', message('answer', { isFinalResponse: false, presentation: 'progress' }));
    expect(useConversationReadStore.getState().entries.background).toBeUndefined();
    chat.updateMessage('background', 'answer', { isFinalResponse: true, presentation: 'answer' });
    expect(hasUnreadReply(useConversationReadStore.getState().entries.background)).toBe(true);
    useSessionStore.getState().setSelectedSession('background');
    expect(hasUnreadReply(useConversationReadStore.getState().entries.background)).toBe(true);
  });

  it('does not turn history hydration, thinking, tools, monitors or child output into unread', () => {
    stop = startConversationUnreadTracking();
    const chat = useChatStore.getState();
    chat.ensureTab('history');
    chat.setSessionMeta('history', { hydratingFromDisk: true });
    chat.addMessage('history', message('old'));
    expect(useConversationReadStore.getState().entries.history).toBeUndefined();
    for (const overrides of [
      { role: 'user' }, { type: 'thinking' }, { type: 'tool_use' }, { isPartial: true },
      { responseContext: { kind: 'monitor-progress' } }, { subAgentDepth: 1 },
      { presentation: 'diagnostic' }, { isApiErrorMessage: true }, { content: '' },
    ] as Partial<ChatMessage>[]) expect(isUnreadReplyCandidate(message('noise', overrides))).toBe(false);
    expect(isUnreadReplyCandidate(message('answer'))).toBe(true);
  });

  it('requires foreground, visible answer content and nonzero viewport size', () => {
    const view = { top: 100, bottom: 600, left: 0, right: 800 };
    const answer = { top: 300, bottom: 500, left: 50, right: 750 };
    expect(isReplyVisible(view, answer, true, true)).toBe(true);
    expect(isReplyVisible(view, answer, false, true)).toBe(false);
    expect(isReplyVisible(view, answer, true, false)).toBe(false);
    expect(isReplyVisible(view, { ...answer, top: 700, bottom: 1_000 }, true, true)).toBe(false);
    expect(isReplyVisible(view, { ...answer, top: 590, bottom: 1_000 }, true, true)).toBe(false);
    expect(isReplyVisible(view, { ...answer, top: 50, bottom: 900 }, true, true)).toBe(true);
    expect(isReplyVisible({ ...view, bottom: 100 }, answer, true, true)).toBe(false);
  });
});
