import { useChatStore, type ChatMessage } from '../stores/chatStore';
import { useConversationReadStore } from '../stores/conversationReadStore';

export function isUnreadReplyCandidate(message: ChatMessage): boolean {
  return message.role === 'assistant' && message.type === 'text'
    && message.isFinalResponse === true && !message.isPartial
    && !message.isApiErrorMessage && message.presentation !== 'diagnostic'
    && message.responseContext?.kind !== 'monitor-progress'
    && (message.subAgentDepth ?? 0) === 0 && !!message.content.trim();
}

/** Observe every tab, including replies arriving while Settings/Task Center is
 * visible. Hydration gets its baseline from list_sessions, not chat selection. */
export function startConversationUnreadTracking(): () => void {
  return useChatStore.subscribe((state, previous) => {
    for (const [id, tab] of state.tabs) {
      const old = previous.tabs.get(id);
      if (tab.messages === old?.messages || tab.sessionMeta.hydratingFromDisk) continue;
      for (let index = tab.messages.length - 1; index >= 0; index--) {
        const message = tab.messages[index];
        if (!isUnreadReplyCandidate(message)) continue;
        useConversationReadStore.getState().observeReply(id, { id: message.id, at: message.timestamp });
        break;
      }
    }
  });
}

export function isReplyVisible(
  viewport: { top: number; bottom: number; left: number; right: number },
  reply: { top: number; bottom: number; left: number; right: number },
  focused: boolean,
  visible: boolean,
): boolean {
  if (!focused || !visible || viewport.bottom <= viewport.top || viewport.right <= viewport.left) return false;
  const height = reply.bottom - reply.top;
  const overlap = Math.min(viewport.bottom, reply.bottom) - Math.max(viewport.top, reply.top);
  return height > 0 && overlap >= Math.min(48, height)
    && Math.min(viewport.right, reply.right) > Math.max(viewport.left, reply.left);
}
