---
title: Conversation unread replies
date: 2026-12-04
status: implemented
---

# Conversation unread replies

The sidebar shows a blue dot for an unread public lead answer. The existing
green running indicator remains independent: a conversation can have both.
Collapsed task groups and workspaces show a blue dot when a member has unread
answers; the accessible label and tooltip include the number of conversations.

## Reading boundary

A reply becomes read when its rendered content is visible in the focused,
visible application window. Selecting a conversation, restoring a tab in the
background, viewing older messages, or opening Settings over the chat does not
consume the unread reply. A visibility callback names the exact answer it saw;
a later reply cannot be cleared by an older callback.

Blue dots represent completed public lead text (`end_turn` / final response).
Thinking, tools, native diagnostics, partial text, monitor progress, user input,
and child-agent activity do not advance unread state. Waiting for input and
execution failures retain their existing activity/diagnostic surfaces.

## Durable identity and persistence

`session_unread.rs` projects the newest final-answer ID and timestamp from the
native JSONL. It tracks input provenance and accounts for removed thinking
blocks and native `apiBlockIndex` so IDs match the frontend message loader.
Single-text wrappers also carry their native UUID, allowing the visible live
row and disk row to match when the SDK omits the block index. The native cursor
corrects historical block IDs without treating that repair as proof of reading;
a recorded UUID can transfer an existing read receipt to the corrected ID.
Older live arrival timestamps do not prevent correction of the same answer. A per-file append cache reads
only new complete lines after initial indexing; truncation and a changed append
boundary reset the cache. No message body or private reasoning is returned.

`list_sessions` carries this cursor as optional `latestReply`. File modification
time, bookkeeping records and running status never stand in for an answer.
Read receipts are stored locally in `blackbox_conversation_read_v1`, survive
app restarts, and migrate when a draft gets its native session ID. Reading
activity is local to this device and does not modify shared session metadata.

On first activation, pre-existing history forms the read baseline because the
older app has no read receipts. Replies created after activation are detected
even if first discovered after restarting. Duplicate native receipts and stale
disk snapshots leave newer unread state intact. Transcript read failures leave
existing receipts intact.

## Validation

- Native tests cover terminal/child/monitor boundaries, private-data exclusion,
  append reads, partial lines, a fresh cache, and transcript replacement.
- Frontend behavioral tests cover activation, offline replies, restart,
  deduplication, stale visibility callbacks, draft promotion, hydration, the
  actual session refresh path, background tabs, and viewport visibility.
- The isolated browser fixture uses the actual sidebar components, chat store,
  unread store and read-visibility hook. It never launches a model or touches
  production conversations.
