import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
const fixture = vi.hoisted(() => ({ sessions: [] as any[], messages: [] as any[], tabs: new Map(), names: {} }));
vi.mock('../../stores/sessionStore', () => ({ useSessionStore: (select: any) => select({ sessions: fixture.sessions, customPreviews: fixture.names }) }));
vi.mock('../../stores/conversationToolsStore', () => ({ useConversationToolsStore: (select: any) => select({ messages: fixture.messages }) }));
vi.mock('../../stores/chatStore', async (original) => ({
  ...await original<typeof import('../../stores/chatStore')>(),
  useChatStore: (select: any) => select({ tabs: fixture.tabs }),
}));
vi.mock('../../stores/settingsStore', () => ({ useSettingsStore: (select: any) => select({ locale: 'zh' }) }));
import { ConversationLinks, conversationLinkState } from '../../components/chat/ConversationLinks';
import { conversationMessageStatus } from '../conversation-message-status';
import type { ConversationMessage, SessionListItem } from '../tauri-bridge';
const message: ConversationMessage = { id: 'r', sourceId: 'source', targetId: 'target', text: 'task', status: 'delivered', createdAt: 100 };
const session: SessionListItem = { id: 'target', preview: 'Review', path: '', cliResumeId: null, project: '/work', projectDir: '-work', modifiedAt: 1 };

describe('compact linked conversations', () => {
  beforeEach(() => { fixture.sessions = [session]; fixture.messages = [message]; fixture.tabs = new Map(); fixture.names = {}; });
  it('shows one clickable row per destination and bounds a long list', () => {
    fixture.messages = [message, { ...message, id: 'later', createdAt: 101 },
      ...Array.from({ length: 5 }, (_, i) => ({ ...message, id: `r${i}`, targetId: `t${i}` }))];
    fixture.sessions = [session, ...Array.from({ length: 5 }, (_, i) => ({ ...session, id: `t${i}`, preview: `Title ${i}` }))];
    const html = renderToStaticMarkup(<ConversationLinks sourceId="source" />);
    expect(html.match(/data-conversation-target=/g)).toHaveLength(4);
    expect(html.match(/data-conversation-target="target"/g)).toHaveLength(1);
    expect(html).toContain('查看全部 6 个会话');
    expect(html).toContain('aria-label="打开会话：Review"');
    expect(html).not.toContain('/work');
  });
  it('does not confuse delivery with completion or expose process text in a reply preview', () => {
    expect(conversationLinkState(message, session, undefined, true).label).toBe('已投递，等待回复');
    const tab: any = { sessionStatus: 'running', messages: [] };
    expect(conversationLinkState(message, session, tab, true).label).toBe('处理中');
    tab.sessionStatus = 'completed';
    tab.messages = [
      { role: 'assistant', type: 'text', content: 'Final answer', isFinalResponse: true, timestamp: 101 },
      { role: 'assistant', type: 'thinking', content: 'PRIVATE', timestamp: 102 },
      { role: 'assistant', type: 'text', content: 'Progress chatter', timestamp: 103 },
    ];
    expect(conversationLinkState(message, session, tab, true)).toEqual({ label: '已回复', preview: 'Final answer' });
    expect(conversationLinkState({ ...message, status: 'uncertain' }, session, tab, true).preview).toBe('');
    fixture.tabs.set('target', tab);
    const html = renderToStaticMarkup(<ConversationLinks sourceId="source" />);
    expect(html).toContain('Final answer');
    expect(html).not.toContain('PRIVATE');
    expect(html).not.toContain('Progress chatter');
  });
  it('ignores unrelated receipts and replies preceding the request', () => {
    expect(renderToStaticMarkup(<ConversationLinks sourceId="unrelated" />)).toBe('');
    const tab: any = { sessionStatus: 'completed', messages: [{ role: 'assistant', type: 'text', content: 'Old answer', isFinalResponse: true, timestamp: 1 }] };
    expect(conversationLinkState(message, session, tab, true).preview).toBe('');
  });
  it('labels actual delivery separately from the requested mode and preserves legacy uncertainty', () => {
    expect(conversationMessageStatus({ ...message, deliveryMode: 'steer' }, true)).toBe('已投递');
    expect(conversationMessageStatus({ ...message, status: 'queued', deliveryMode: 'queue' }, true)).toBe('排队中');
    expect(conversationMessageStatus({ ...message, deliveryAction: 'started' }, true)).toBe('已启动');
    expect(conversationMessageStatus({ ...message, deliveryAction: 'resumed' }, true)).toBe('已续接');
    expect(conversationLinkState({ ...message, deliveryAction: 'steered' }, session, undefined, true).label).toBe('已引导，等待回复');
  });
});
