import { create } from 'zustand';
import type { SessionListItem } from '../lib/tauri-bridge';

export interface ReplyCursor { id: string; at: number }
export interface ConversationReadEntry { latest: ReplyCursor | null; readId: string | null }
interface ReadState {
  activatedAt: number;
  entries: Record<string, ConversationReadEntry>;
  observeSessions: (sessions: Pick<SessionListItem, 'id' | 'latestReply'>[]) => void;
  observeReply: (sessionId: string, reply: ReplyCursor) => void;
  markRead: (sessionId: string, replyId: string) => void;
  replaceSessionId: (previous: string, next: string) => void;
}

export const CONVERSATION_READ_KEY = 'blackbox_conversation_read_v1';
type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function validReply(value: any): value is ReplyCursor {
  return value && typeof value.id === 'string' && value.id.length > 0
    && Number.isFinite(value.at) && value.at >= 0;
}

export function hasUnreadReply(entry: ConversationReadEntry | undefined): boolean {
  return !!entry?.latest && entry.latest.id !== entry.readId;
}

/** Local read receipts survive app restarts. They never edit the native transcript
 * or share the user's reading activity with another machine. */
export function createConversationReadStore(storage?: StorageLike, now = Date.now()) {
  let activatedAt = now;
  const entries: Record<string, ConversationReadEntry> = {};
  try {
    const saved = JSON.parse(storage?.getItem(CONVERSATION_READ_KEY) || 'null');
    if (saved?.version === 1 && Number.isFinite(saved.activatedAt)) {
      activatedAt = saved.activatedAt;
      for (const [id, raw] of Object.entries(saved.entries || {})) {
        const value = raw as ConversationReadEntry;
        if (value && (value.latest === null || validReply(value.latest))
          && (value.readId === null || typeof value.readId === 'string')) entries[id] = value;
      }
    }
  } catch { /* A malformed cache must not prevent the conversation list loading. */ }

  const persist = (next: Record<string, ConversationReadEntry>) => {
    try { storage?.setItem(CONVERSATION_READ_KEY, JSON.stringify({ version: 1, activatedAt, entries: next })); }
    catch (error) { console.warn('[Black Box] Unable to persist conversation read state', error); }
  };
  return create<ReadState>()((set, get) => ({
    activatedAt, entries,
    observeSessions: (sessions) => {
      const previous = get().entries;
      const next = { ...previous };
      let changed = false;
      for (const session of sessions) {
        if (session.latestReply === undefined) continue; // Failed/older backend projection.
        const reply = session.latestReply;
        const existing = next[session.id];
        if (!existing) {
          // Upgrade/import has no historical read evidence. Baseline old answers;
          // replies arriving after feature activation remain unread, even offline.
          next[session.id] = { latest: reply, readId: reply && reply.at < activatedAt ? reply.id : null };
          changed = true;
        } else if (reply && reply.id !== existing.latest?.id && reply.at >= (existing.latest?.at ?? 0)) {
          next[session.id] = { ...existing, latest: reply };
          changed = true;
        }
      }
      // Also persist the activation boundary when there are no sessions yet.
      persist(next);
      if (changed) set({ entries: next });
    },
    observeReply: (sessionId, reply) => {
      const previous = get().entries;
      const existing = previous[sessionId];
      if (!validReply(reply) || existing?.latest?.id === reply.id
        || (existing?.latest && reply.at < existing.latest.at)) return;
      const next = { ...previous, [sessionId]: { latest: reply, readId: existing?.readId ?? null } };
      persist(next);
      set({ entries: next });
    },
    markRead: (sessionId, replyId) => {
      const previous = get().entries;
      const existing = previous[sessionId];
      // A visibility callback for the previous answer cannot consume a new one.
      if (existing?.latest?.id !== replyId || existing.readId === replyId) return;
      const next = { ...previous, [sessionId]: { ...existing, readId: replyId } };
      persist(next);
      set({ entries: next });
    },
    replaceSessionId: (previousId, nextId) => {
      if (previousId === nextId) return;
      const previous = get().entries;
      if (!previous[previousId]) return;
      const next = { ...previous };
      if ((previous[previousId].latest?.at ?? 0) >= (previous[nextId]?.latest?.at ?? 0)) next[nextId] = previous[previousId];
      delete next[previousId];
      persist(next);
      set({ entries: next });
    },
  }));
}

export const useConversationReadStore = createConversationReadStore(
  typeof localStorage === 'undefined' ? undefined : localStorage,
);
