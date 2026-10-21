import type { ChatMessage } from '../stores/chatStore';

/** An unanswered historical request can be expired without being answered.
 * Only live/retryable requests belong in the composer or block new input. */
export function isOpenInteraction(message: ChatMessage): boolean {
  return ['question', 'permission', 'plan_review'].includes(message.type)
    && !message.resolved
    && message.interactionState !== 'resolved'
    && message.interactionState !== 'expired';
}

export function latestOpenInteraction(messages: readonly ChatMessage[]): ChatMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (isOpenInteraction(messages[index])) return messages[index];
  }
  return null;
}
