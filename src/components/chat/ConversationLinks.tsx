import { useState } from 'react';
import { useSessionStore } from '../../stores/sessionStore';
import { useChatStore, isSessionBusy, type TabSession } from '../../stores/chatStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useConversationToolsStore } from '../../stores/conversationToolsStore';
import { isUnreadReplyCandidate } from '../../lib/conversation-unread';
import { conversationDeliveryWait, conversationMessageStatus } from '../../lib/conversation-message-status';
import { bridge, type ConversationMessage, type SessionListItem } from '../../lib/tauri-bridge';

export function conversationLinkState(message: ConversationMessage, session: SessionListItem | undefined,
  tab: TabSession | undefined, zh: boolean, receipts: ConversationMessage[] = []): { label: string; preview: string } {
  const label = (cn: string, en: string) => ({ label: zh ? cn : en, preview: '' });
  const preview = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 180);
  if (!session && !message.targetId.startsWith('codex:')) return label('会话不可用', 'Conversation unavailable');
  if (message.status === 'preparing') return label('正在整理任务组', 'Preparing task group');
  if (message.status === 'failed') return label('未投递', 'Not delivered');
  if (message.status === 'uncertain') return label('投递结果待核实', 'Check delivery outcome');
  if (message.status === 'cancelled') return label('已取消', 'Cancelled');
  const wait = conversationDeliveryWait(message, zh);
  if (wait) return wait;
  if (message.status === 'queued' && message.targetId.startsWith('codex:')) return {
    label: conversationMessageStatus(message, zh), preview: '',
  };
  if (message.status === 'queued') return message.deliveryMode === 'queue'
    ? label('排队中', 'Queued')
    : isSessionBusy(tab?.sessionStatus) ? label('等待接收引导', 'Waiting to steer') : label('等待启动', 'Waiting to start');
  if (message.status === 'dispatching') return label('投递中', 'Delivering');
  if (message.inReplyTo) return label('回信已投递', 'Reply delivered');
  // A local final answer can be for another task. Only a reverse delivery
  // receipt proves that text was sent back to this conversation.
  const incoming = [...receipts].sort((a, b) => b.createdAt - a.createdAt)
    .filter((r) => r.sourceId === message.targetId && r.targetId === message.sourceId);
  const linkedReply = incoming.find((r) => r.inReplyTo === message.id);
  if (linkedReply) {
    if (linkedReply.status === 'delivered') return { ...label('已收到回信', 'Reply received'), preview: preview(linkedReply.text) };
    if (linkedReply.status === 'queued' || linkedReply.status === 'dispatching') return label('对方回信待投递', 'Reply awaiting delivery');
    if (linkedReply.status === 'uncertain') return label('回信投递待核实', 'Check reply delivery');
    if (linkedReply.status === 'failed') return label('回信投递失败', 'Reply delivery failed');
    if (linkedReply.status === 'cancelled') return label('回信已取消', 'Reply cancelled');
  }
  const unlinkedMessage = incoming.find((r) => !r.inReplyTo && r.status === 'delivered' && r.createdAt >= message.createdAt);
  if (unlinkedMessage) return { ...label('收到对方消息 · 未关联此任务', 'Peer message received · not linked to this task'), preview: preview(unlinkedMessage.text) };
  if (tab?.waitingFor) return label('待你处理', 'Needs your attention');
  if (isSessionBusy(tab?.sessionStatus)) return label('处理中', 'Working');
  if (tab?.sessionStatus === 'error') return label('运行遇到错误', 'Run encountered an error');
  if (tab?.sessionStatus === 'stopped') return label('已停止', 'Stopped');
  const reply = tab && [...tab.messages].reverse().find((m) => isUnreadReplyCandidate(m) && m.timestamp >= message.createdAt);
  if (reply) return { ...label('对方最新动态 · 暂无回信记录', 'Latest peer activity · no reply receipt'), preview: preview(reply.content) };
  if ((session?.latestReply?.at ?? 0) >= message.createdAt) return label('对方有新动态 · 暂无回信记录', 'New peer activity · no reply receipt');
  return { label: conversationMessageStatus(message, zh) + (zh ? '，等待回复' : ' · waiting for reply'), preview: '' };
}

export function ConversationLinks({ messages }: { messages: readonly ConversationMessage[] }) {
  const zh = useSettingsStore((s) => s.locale === 'zh');
  const receipts = useConversationToolsStore((s) => s.messages);
  const codexConversations = useConversationToolsStore((s) => s.codexConversations);
  const [openError, setOpenError] = useState('');
  const sessions = useSessionStore((s) => s.sessions);
  const names = useSessionStore((s) => s.customPreviews);
  const tabs = useChatStore((s) => s.tabs);
  const [expanded, setExpanded] = useState(false);
  // Deduplicate destinations only within this answer's sends. Other turns
  // retain their own receipts and never acquire a conversation-wide footer.
  const latest = new Map<string, ConversationMessage>();
  for (const message of [...messages].sort((a, b) => b.createdAt - a.createdAt)) {
    if (!latest.has(message.targetId)) latest.set(message.targetId, message);
  }
  const links = [...latest.values()];
  if (!links.length) return null;
  return <section data-testid="conversation-links" aria-label={zh ? '关联会话' : 'Related conversations'}
    className="my-3 overflow-hidden rounded-xl border border-border-subtle bg-bg-secondary/50 divide-y divide-border-subtle">
    {(expanded ? links : links.slice(0, 4)).map((message) => {
      const external = message.targetId.startsWith('codex:');
      const codex = codexConversations.find((s) => s.id === message.targetId);
      const session = sessions.find((s) => s.id === message.targetId);
      const state = conversationLinkState(message, session, tabs.get(message.targetId), zh, receipts);
      const title = names[message.targetId] || codex?.title || session?.preview || (external ? message.targetId : (zh ? '新会话' : 'New conversation'));
      return <button key={message.targetId} data-conversation-target={message.targetId} data-conversation-message-id={message.id}
        type="button" disabled={!session && !external} aria-label={(zh ? '打开会话：' : 'Open conversation: ') + title}
        onClick={() => {
          if (external) { void bridge.openCodexConversation(message.targetId).catch((e) => setOpenError(String(e))); return; }
          useSettingsStore.getState().setMainView('chat');
          window.dispatchEvent(new CustomEvent('blackbox:open-session', {
            detail: { sessionId: message.targetId },
          }));
        }} className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-bg-tertiary disabled:opacity-50">
        <svg aria-hidden width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" className="shrink-0 text-text-secondary">
          <path d="M17 9.5a7 7 0 0 1-7 7c-1.2 0-2.3-.3-3.3-.8L3 17l1.2-3.5A7 7 0 1 1 17 9.5Z"/>
        </svg>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-text-primary">{external ? 'Codex · ' : ''}{title}</span>
          <span className="block truncate text-xs text-text-secondary" title={message.detail || state.label}>
            {state.label}
          </span>
          {state.preview && <span className="block truncate text-xs text-text-tertiary" title={state.preview}>{state.preview}</span>}
        </span>
        <span aria-hidden className="shrink-0 text-text-tertiary">↗</span>
      </button>;
    })}
    {openError && <p role="alert" className="px-4 py-2 text-xs text-red-500">{openError}</p>}
    {links.length > 4 && <button type="button" className="w-full px-4 py-2 text-xs text-text-secondary hover:bg-bg-tertiary"
      aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? (zh ? '收起' : 'Show less') : (zh ? `查看全部 ${links.length} 个会话` : `Show all ${links.length} conversations`)}
    </button>}
  </section>;
}
