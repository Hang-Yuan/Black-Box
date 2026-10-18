import { useT } from '../../lib/i18n';
import { hasUnreadReply, useConversationReadStore } from '../../stores/conversationReadStore';

export function UnreadIndicator({ sessionIds, group = false }: { sessionIds: string[]; group?: boolean }) {
  const count = useConversationReadStore((state) => sessionIds.reduce((sum, id) => sum + Number(hasUnreadReply(state.entries[id])), 0));
  const t = useT();
  if (!count) return null;
  const label = group ? `${count} ${t('conv.unreadConversations')}` : t('conv.unreadReply');
  return <span data-unread-indicator role="img" aria-label={label} title={label}
    className="flex-shrink-0 w-2 h-2 rounded-full bg-blue-500" />;
}
