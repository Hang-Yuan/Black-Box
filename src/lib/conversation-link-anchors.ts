import type { ChatMessage } from '../stores/chatStore';
import type { ConversationDisplayItem } from './conversation-presentation';
import { isDiagnosticMessage } from './message-semantics';
import type { ConversationMessage } from './tauri-bridge';

const SEND_TOOLS = new Set([
  'mcp__blackbox_host__send_message',
  'mcp__blackbox_host__reply_message',
  'mcp__blackbox_host__create_conversation',
  'mcp__blackbox_host__create_codex_conversation',
  'mcp__blackbox_host__send_codex_message',
]);

/** Accept a receipt only from a sending tool's structured result. Reading a
 * receipt or mentioning a destination in prose must not create another card. */
function sentReceiptId(value: unknown, sourceId: string, receipts: Map<string, ConversationMessage>, depth = 0): string | undefined {
  if (depth > 5) return undefined;
  if (typeof value === 'string') {
    try { return sentReceiptId(JSON.parse(value), sourceId, receipts, depth + 1); }
    catch { return undefined; }
  }
  if (Array.isArray(value)) {
    for (const block of value) {
      const id = sentReceiptId(block, sourceId, receipts, depth + 1);
      if (id) return id;
    }
    return undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const result = value as Record<string, unknown>;
  const receipt = typeof result.id === 'string' ? receipts.get(result.id) : undefined;
  if (receipt && receipt.sourceId === sourceId && result.sourceId === sourceId
    && result.targetId === receipt.targetId) return receipt.id;
  if (result.type === 'text') return sentReceiptId(result.text, sourceId, receipts, depth + 1);
  return sentReceiptId(result.content, sourceId, receipts, depth + 1);
}

export function conversationLinkAnchorId(item: ConversationDisplayItem): string {
  return item.kind === 'message' ? item.msg.id : item.msgs[0].id;
}

/** Attach each send to the next visible answer in that segment. Until that
 * answer exists (including interrupted turns), keep the card at its tool row.
 * New user/peer input ends the segment; later answers never inherit old cards.
 * Native tool results survive reload, so no timestamp guess or UI-only binding
 * is needed. Manual panel sends remain in the conversation message panel. */
export function buildConversationLinkAnchors(
  items: readonly ConversationDisplayItem[],
  sourceId: string | null,
  messages: readonly ConversationMessage[],
): Map<string, ConversationMessage[]> {
  const anchors = new Map<string, ConversationMessage[]>();
  if (!sourceId) return anchors;
  const receipts = new Map(messages.map((message) => [message.id, message]));
  const claimed = new Set<string>();
  const nextAnswers: Array<string | undefined> = [];
  let nextAnswer: string | undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === 'message') {
      if (item.msg.role === 'user') nextAnswer = undefined;
      else if (item.msg.role === 'assistant' && item.msg.type === 'text' && !isDiagnosticMessage(item.msg)) {
        nextAnswer = item.msg.id;
      }
    }
    nextAnswers[index] = nextAnswer;
  }
  items.forEach((item, index) => {
    const tools: readonly ChatMessage[] = item.kind === 'message' ? [item.msg] : item.msgs;
    for (const tool of tools) {
      if (tool.type !== 'tool_use' || tool.role !== 'assistant' || (tool.subAgentDepth ?? 0) > 0
        || !SEND_TOOLS.has(tool.toolName ?? '')) continue;
      const id = sentReceiptId(tool.toolResultContent, sourceId, receipts)
        ?? sentReceiptId(tool.toolResult, sourceId, receipts);
      if (!id || claimed.has(id)) continue;
      claimed.add(id);
      const anchor = nextAnswers[index] ?? conversationLinkAnchorId(item);
      const linked = anchors.get(anchor) ?? [];
      linked.push(receipts.get(id)!);
      anchors.set(anchor, linked);
    }
  });
  return anchors;
}
