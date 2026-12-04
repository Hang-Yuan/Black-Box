import { create } from 'zustand';
import type { SessionListItem } from '../lib/tauri-bridge';

export interface ReplyCursor { id: string; at: number; recordUuid?: string; legacyId?: string }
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
    && Number.isFinite(value.at) && value.at >= 0
    && (value.recordUuid === undefined || typeof value.recordUuid === 'string')
    && (value.legacyId === undefined || typeof value.legacyId === 'string');
}

function sameRecord(left: ReplyCursor | null | undefined, right: ReplyCursor): boolean {
  return !!left?.recordUuid && left.recordUuid === right.recordUuid;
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
        } else if (reply) {
          const latest = existing.latest;
          const same = sameRecord(latest, reply);
          const repairLegacy = !!latest && !latest.recordUuid && !!reply.legacyId && reply.legacyId === latest.id;
          // Native block numbering is authoritative for the same record, even
          // when a live arrival timestamp was a few ms later than JSONL time.
          if (same || repairLegacy || reply.at >= (latest?.at ?? 0)) {
            const corrected = { ...reply, at: same || repairLegacy || latest?.id === reply.id
              ? Math.max(reply.at, latest?.at ?? 0) : reply.at };
            const readId = same && existing.readId === latest?.id ? reply.id : existing.readId;
            if (JSON.stringify(latest) !== JSON.stringify(corrected) || readId !== existing.readId) {
              next[session.id] = { latest: corrected, readId };
              changed = true;
            }
          }
        }
      }
      // Also persist the activation boundary when there are no sessions yet.
      persist(next);
      if (changed) set({ entries: next });
    },
    observeReply: (sessionId, reply) => {
      const previous = get().entries;
      const existing = previous[sessionId];
      if (!validReply(reply) || sameRecord(existing?.latest, reply)
        || (existing?.latest && reply.at < existing.latest.at)) return;
      // Live SDK events may omit apiBlockIndex. Keep the disk cursor when its
      // UUID identifies the same row; enrich old same-ID cursors without unread.
      if (existing?.latest?.id === reply.id) {
        if (!reply.recordUuid || existing.latest.recordUuid) return;
        const next = { ...previous, [sessionId]: { ...existing,
          latest: { ...existing.latest, recordUuid: reply.recordUuid } } };
        persist(next);
        set({ entries: next });
        return;
      }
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
