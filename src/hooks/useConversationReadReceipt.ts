import { useEffect, type RefObject } from 'react';
import { isReplyVisible, isUnreadReplyCandidate } from '../lib/conversation-unread';
import type { ChatMessage } from '../stores/chatStore';
import { hasUnreadReply, useConversationReadStore } from '../stores/conversationReadStore';

/** A selected tab is not proof of reading: require a foreground window and a
 * rendered answer in the conversation viewport, after scroll restoration. */
export function useConversationReadReceipt(
  sessionId: string | null,
  scrollRef: RefObject<HTMLDivElement | null>,
  restoringRef: RefObject<boolean>,
  renderedMessages: readonly ChatMessage[],
  enabled = true,
) {
  const entry = useConversationReadStore((state) => sessionId ? state.entries[sessionId] : undefined);
  const renderedReplyId = entry?.latest && renderedMessages.some((message) =>
    message.id === entry.latest?.id && isUnreadReplyCandidate(message)) ? entry.latest.id : null;
  useEffect(() => {
    const root = scrollRef.current;
    const replyId = entry?.latest?.id;
    if (!enabled || !root || !sessionId || !replyId || !renderedReplyId || !hasUnreadReply(entry)) return;
    const target = Array.from(root.querySelectorAll<HTMLElement>('[data-conversation-reply-id]'))
      .find((element) => element.dataset.conversationReplyId === replyId);
    if (!target) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      if (timer !== undefined) return;
      // Let layout, hydration and saved scroll position settle before clearing.
      timer = setTimeout(() => {
        timer = undefined;
        if (restoringRef.current || !target.isConnected) return;
        const rect = root.getBoundingClientRect();
        const viewport = { top: Math.max(rect.top, 0), bottom: Math.min(rect.bottom, window.innerHeight),
          left: Math.max(rect.left, 0), right: Math.min(rect.right, window.innerWidth) };
        const reply = target.getBoundingClientRect();
        // Settings, a lightbox, or another modal may cover a mounted chat.
        const surface = document.elementFromPoint(
          (Math.max(viewport.left, reply.left) + Math.min(viewport.right, reply.right)) / 2,
          (Math.max(viewport.top, reply.top) + Math.min(viewport.bottom, reply.bottom)) / 2,
        );
        if (surface && target.contains(surface)
          && isReplyVisible(viewport, reply, document.hasFocus(), document.visibilityState === 'visible')) {
          useConversationReadStore.getState().markRead(sessionId, replyId);
        }
      }, 200);
    };
    const observer = new IntersectionObserver(check, { root, threshold: [0, 0.1, 0.5, 1] });
    observer.observe(target);
    // Removing an overlay doesn't change the answer's intersection rectangle.
    const overlays = new MutationObserver(check);
    overlays.observe(document.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'open'] });
    root.addEventListener('scroll', check, { passive: true });
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    check();
    return () => {
      clearTimeout(timer); observer.disconnect(); overlays.disconnect();
      root.removeEventListener('scroll', check);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [sessionId, entry, renderedReplyId, enabled, scrollRef, restoringRef]);
}
