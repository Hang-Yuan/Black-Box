import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONVERSATION_READ_KEY, createConversationReadStore, hasUnreadReply, useConversationReadStore } from '../../stores/conversationReadStore';
import { isReplyVisible, isUnreadReplyCandidate, matchesReplyCursor, startConversationUnreadTracking } from '../conversation-unread';
import { useChatStore, type ChatMessage } from '../../stores/chatStore';
import { useSessionStore } from '../../stores/sessionStore';
import { bridge } from '../tauri-bridge';
import { parseSessionMessages } from '../session-loader';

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
  it('keeps five dated conversations independent across the reported switching order and restart', () => {
    const ids = ['four-days', 'three-days', 'two-days', 'yesterday', 'today'];
    const entries = Object.fromEntries(ids.map((id, i) => [id, {
      latest: reply(`${id}_text_0`, 2_000 + i * 1_000 + (i === 1 ? 9 : 0)),
      readId: i === 1 ? 'earlier_text_0' : `${id}_text_${i === 3 ? 0 : 1}`,
    }]));
    localStorage.setItem(CONVERSATION_READ_KEY, JSON.stringify({ version: 1, activatedAt: 100, entries }));
    const store = createConversationReadStore(localStorage);
    const sessions = ids.map((id, i) => ({ id, latestReply: {
      id: `${id}_text_${i === 3 ? 0 : 1}`, at: 2_000 + i * 1_000,
      recordUuid: `${id}-record`, ...(i === 3 ? {} : { legacyId: `${id}_text_0` }),
    } }));
    store.getState().observeSessions(sessions);
    expect(ids.map(id => hasUnreadReply(store.getState().entries[id]))).toEqual([false, true, false, false, false]);
    for (const i of [2, 3, 4, 1, 0, 4, 2, 1]) {
      store.getState().markRead(ids[i], sessions[i].latestReply.id);
      store.getState().observeSessions(sessions);
    }
    const restarted = createConversationReadStore(localStorage);
    restarted.getState().observeSessions(sessions);
    expect(ids.map(id => hasUnreadReply(restarted.getState().entries[id]))).toEqual(ids.map(() => false));
    restarted.getState().observeReply('today', reply('genuinely-new-answer', 8_000));
    expect(ids.map(id => hasUnreadReply(restarted.getState().entries[id]))).toEqual([false, false, false, false, true]);
  });

  it('repairs an installed legacy cursor even when the live receipt was a few milliseconds later', () => {
    localStorage.setItem(CONVERSATION_READ_KEY, JSON.stringify({ version: 1, activatedAt: 100, entries: {
      old: { latest: reply('answer_text_0', 2_009), readId: 'answer_text_1' },
      unseen: { latest: reply('new_text_0', 3_009), readId: 'earlier_text_0' },
    } }));
    const store = createConversationReadStore(localStorage);
    const sessions = [
      { id: 'old', latestReply: { id: 'answer_text_1', at: 2_000, recordUuid: 'record', legacyId: 'answer_text_0' } },
      { id: 'unseen', latestReply: { id: 'new_text_1', at: 3_000, recordUuid: 'new-record', legacyId: 'new_text_0' } },
    ];
    store.getState().observeSessions(sessions);
    expect(store.getState().entries.old.latest?.id).toBe('answer_text_1');
    expect(hasUnreadReply(store.getState().entries.old)).toBe(false);
    expect(store.getState().entries.unseen.latest?.id).toBe('new_text_1');
    expect(hasUnreadReply(store.getState().entries.unseen)).toBe(true);
    const restarted = createConversationReadStore(localStorage);
    restarted.getState().observeSessions(sessions);
    expect(hasUnreadReply(restarted.getState().entries.old)).toBe(false);
    expect(hasUnreadReply(restarted.getState().entries.unseen)).toBe(true);
  });

  it('keeps a read live answer read through native refresh and later live updates with the same record UUID', () => {
    stop = startConversationUnreadTracking();
    const chat = useChatStore.getState();
    chat.ensureTab('live');
    const raw = { type: 'assistant', uuid: 'same-record', timestamp: 2_009,
      message: { id: 'answer', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Answer' }] } };
    chat.addMessage('live', parseSessionMessages([raw]).messages[0]);
    useConversationReadStore.getState().markRead('live', 'answer_text_0');
    const native = { id: 'answer_text_1', at: 2_000, recordUuid: raw.uuid, legacyId: 'answer_text_0' };
    useConversationReadStore.getState().observeSessions([{ id: 'live', latestReply: native }]);
    expect(useConversationReadStore.getState().entries.live.latest?.id).toBe('answer_text_1');
    expect(hasUnreadReply(useConversationReadStore.getState().entries.live)).toBe(false);
    chat.updateMessage('live', 'answer_text_0', { content: 'Answer, with a file link' });
    expect(useConversationReadStore.getState().entries.live.latest?.id).toBe('answer_text_1');
    expect(hasUnreadReply(useConversationReadStore.getState().entries.live)).toBe(false);
    useConversationReadStore.getState().observeSessions([{ id: 'live', latestReply: {
      id: 'answer_text_2', at: 2_100, recordUuid: 'distinct-record', legacyId: 'answer_text_0',
    } }]);
    expect(hasUnreadReply(useConversationReadStore.getState().entries.live)).toBe(true);
  });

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
  it('locates the visible live row by native record UUID without consuming another text block', () => {
    const cursor = { id: 'answer_text_1', at: 2_000, recordUuid: 'record' };
    expect(matchesReplyCursor(message('answer_text_0', { assistantRecordUuid: 'record' }), cursor)).toBe(true);
    expect(matchesReplyCursor(message('answer_text_0', { assistantRecordUuid: 'different' }), cursor)).toBe(false);
    expect(matchesReplyCursor(message('answer_text_0'), cursor)).toBe(false);
    expect(matchesReplyCursor(message('answer_text_1'), cursor)).toBe(true);
    expect(matchesReplyCursor(message('answer_text_0', { assistantRecordUuid: 'record', isPartial: true }), cursor)).toBe(false);
  });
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
