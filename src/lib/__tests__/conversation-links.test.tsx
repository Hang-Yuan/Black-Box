import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
const fixture = vi.hoisted(() => ({ sessions: [] as any[], messages: [] as any[], tabs: new Map(), names: {} }));
vi.mock('../../stores/sessionStore', () => ({ useSessionStore: (select: any) => select({ sessions: fixture.sessions, customPreviews: fixture.names }) }));
vi.mock('../../stores/conversationToolsStore', () => ({ useConversationToolsStore: (select: any) => select({ messages: fixture.messages, codexConversations: [{ id: 'codex:10000000-0000-4000-8000-000000000001', title: 'Codex fixture' }] }) }));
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
  it('keeps grouped creation visibly pending before sidebar assignment is durable', () => {
    const preparing: ConversationMessage = { ...message, status: 'preparing' };
    expect(conversationLinkState(preparing, session, undefined, true).label).toBe('正在整理任务组');
    expect(conversationMessageStatus(preparing, false)).toBe('Preparing task group');
  });
  it('shows a Codex transport failure on the send card instead of waiting to start', () => {
    const external: ConversationMessage = { ...message, status: 'queued', deliveryMode: 'steer',
      targetId: 'codex:10000000-0000-4000-8000-000000000001',
      detail: 'Waiting for Codex desktop conversation: Unsupported Codex IPC frame size' };
    expect(conversationLinkState(external, undefined, undefined, true)).toEqual({
      label: '投递受阻', preview: '目标会话状态超出连接组件上限，请更新 Black Box',
    });
    expect(conversationMessageStatus(external, false)).toBe('Delivery blocked');
    expect(conversationLinkState({ ...external, detail: null }, undefined, undefined, true).label).toBe('等待投递');
    const html = renderToStaticMarkup(<ConversationLinks messages={[external]} />);
    expect(html).toContain('投递受阻');
    expect(html).toContain('请更新 Black Box');
    expect(html).not.toContain('等待启动');
    expect(html).not.toContain('已投递');
  });
  it.each([
    ['Codex conversation needs to be loaded', '正在恢复目标会话'],
    ['Codex is waiting for an interaction', '等待对方接收'],
    ['Codex is busy or waiting for approval', '等待对方接收'],
    ['Codex desktop is not available', '等待连接 Codex'],
    ['Waiting for Codex desktop conversation: Unsupported Codex state protocol', '连接版本不兼容'],
    ['Waiting for Codex desktop conversation: Codex IPC response timed out', '连接受阻，等待重试'],
  ])('explains pending Codex state: %s', (detail, label) => {
    const external: ConversationMessage = { ...message, status: 'queued', targetId: 'codex:fixture', detail };
    expect(conversationLinkState(external, undefined, undefined, true).label).toBe(label);
    expect(conversationLinkState({ ...external, status: 'delivered' }, undefined, undefined, true).label).toBe('已投递，等待回复');
  });
  it('keeps a native queued input pending until the target accepts the exact receipt', () => {
    const external: ConversationMessage = { ...message, status: 'dispatching', targetId: 'codex:fixture',
      detail: 'Codex background delivery: waiting for native acceptance' };
    expect(conversationLinkState(external, undefined, undefined, true)).toEqual({
      label: '已进入 Codex 队列', preview: '消息已保存到 Codex；目标空闲后处理，收到接收回执才算已投递',
    });
    expect(conversationMessageStatus(external, false)).toBe('Queued in Codex');
    expect(conversationMessageStatus({ ...external, detail: 'Codex background wake pending: timeout' }, true)).toBe('后台唤醒待重试');
    expect(conversationLinkState({ ...external, status: 'uncertain' }, undefined, undefined, true).label).toBe('投递结果待核实');
    expect(conversationLinkState({ ...external, status: 'delivered' }, undefined, undefined, true).label).toBe('已投递，等待回复');
  });
  it('keeps a Codex card clickable and binds its returned result to the receipt', () => {
    const external = { ...message, targetId: 'codex:10000000-0000-4000-8000-000000000001' };
    const reply = { ...message, id: 'reply', sourceId: external.targetId, targetId: message.sourceId, inReplyTo: message.id, text: 'Returned fixture' };
    fixture.messages.push(reply);
    expect(conversationLinkState(external, undefined, undefined, true, [reply])).toEqual({ label: '已收到回信', preview: 'Returned fixture' });
    const html = renderToStaticMarkup(<ConversationLinks messages={[external]} />);
    expect(html).toContain('Codex · Codex fixture');
    expect(html).not.toMatch(/<button[^>]*\sdisabled(?:=|\s|>)/);
    expect(html).toContain('Returned fixture');
  });
  beforeEach(() => { fixture.sessions = [session]; fixture.messages = [message]; fixture.tabs = new Map(); fixture.names = {}; });
  it('shows one clickable row per destination and bounds a long list', () => {
    fixture.messages = [message, { ...message, id: 'later', createdAt: 101 },
      ...Array.from({ length: 5 }, (_, i) => ({ ...message, id: `r${i}`, targetId: `t${i}` }))];
    fixture.sessions = [session, ...Array.from({ length: 5 }, (_, i) => ({ ...session, id: `t${i}`, preview: `Title ${i}` }))];
    const html = renderToStaticMarkup(<ConversationLinks messages={fixture.messages} />);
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
    expect(conversationLinkState(message, session, tab, true)).toEqual({ label: '对方最新动态 · 暂无回信记录', preview: 'Final answer' });
    expect(conversationLinkState({ ...message, status: 'uncertain' }, session, tab, true).preview).toBe('');
    fixture.tabs.set('target', tab);
    const html = renderToStaticMarkup(<ConversationLinks messages={[message]} />);
    expect(html).toContain('Final answer');
    expect(html).toContain('暂无回信记录');
    expect(html).not.toContain('PRIVATE');
    expect(html).not.toContain('Progress chatter');
  });
  it('shows a linked delivered reply even when a later local answer exists or the peer is busy', () => {
    const tab: any = { sessionStatus: 'running', messages: [{ role: 'assistant', type: 'text',
      content: '01:46 local answer', isFinalResponse: true, timestamp: 200 }] };
    const reply: ConversationMessage = { ...message, id: 'reply', sourceId: 'target', targetId: 'source',
      text: '01:10 returned result', inReplyTo: 'r', createdAt: 120 };
    expect(conversationLinkState(message, session, tab, true, [reply])).toEqual({ label: '已收到回信', preview: reply.text });
    fixture.tabs.set('target', tab); fixture.messages.push(reply);
    const html = renderToStaticMarkup(<ConversationLinks messages={[message]} />);
    expect(html).toContain('已收到回信');
    expect(html).toContain('01:10 returned result');
    expect(html).not.toContain('01:46 local answer');
  });
  it.each([
    ['queued', '对方回信待投递'], ['dispatching', '对方回信待投递'],
    ['uncertain', '回信投递待核实'], ['failed', '回信投递失败'], ['cancelled', '回信已取消'],
  ] as const)('does not present a %s return as received', (status, label) => {
    const reply = { ...message, id: 'return', sourceId: 'target', targetId: 'source', inReplyTo: 'r', status };
    expect(conversationLinkState(message, session, undefined, true, [reply])).toEqual({ label, preview: '' });
  });
  it('does not attribute another request’s reply or another conversation’s message to this request', () => {
    const otherReply = { ...message, id: 'return', sourceId: 'target', targetId: 'source', inReplyTo: 'different-task' };
    const wrongSource = { ...otherReply, sourceId: 'third-party', inReplyTo: 'r' };
    expect(conversationLinkState(message, session, undefined, true, [otherReply, wrongSource]).label).toBe('已投递，等待回复');
  });
  it('keeps historical unlinked return messages visible without inventing a task correlation', () => {
    const reverseMessage = { ...message, id: 'old-return', sourceId: 'target', targetId: 'source', createdAt: 110, text: 'Legacy return' };
    expect(conversationLinkState(message, session, undefined, true, [reverseMessage])).toEqual({
      label: '收到对方消息 · 未关联此任务', preview: 'Legacy return',
    });
    expect(conversationLinkState({ ...message, inReplyTo: 'parent' }, session, undefined, true).label).toBe('回信已投递');
  });
  it('ignores unrelated receipts and replies preceding the request', () => {
    expect(renderToStaticMarkup(<ConversationLinks messages={[]} />)).toBe('');
    const tab: any = { sessionStatus: 'completed', messages: [{ role: 'assistant', type: 'text', content: 'Old answer', isFinalResponse: true, timestamp: 1 }] };
    expect(conversationLinkState(message, session, tab, true).preview).toBe('');
  });
  it('renders only this answer’s sends, even when the same session has many other receipts', () => {
    fixture.messages.push({ ...message, id: 'another-send', targetId: 'another-target' });
    fixture.sessions.push({ ...session, id: 'another-target', preview: 'Unrelated task' });
    const html = renderToStaticMarkup(<ConversationLinks messages={[message]} />);
    expect(html.match(/data-conversation-target=/g)).toHaveLength(1);
    expect(html).toContain('data-conversation-message-id="r"');
    expect(html).not.toContain('Unrelated task');
  });
  it('labels actual delivery separately from the requested mode and preserves legacy uncertainty', () => {
    expect(conversationMessageStatus({ ...message, deliveryMode: 'steer' }, true)).toBe('已投递');
    expect(conversationMessageStatus({ ...message, status: 'queued', deliveryMode: 'queue' }, true)).toBe('排队中');
    expect(conversationMessageStatus({ ...message, deliveryAction: 'started' }, true)).toBe('已启动');
    expect(conversationMessageStatus({ ...message, deliveryAction: 'resumed' }, true)).toBe('已续接');
    expect(conversationLinkState({ ...message, deliveryAction: 'steered' }, session, undefined, true).label).toBe('已引导，等待回复');
  });
});
