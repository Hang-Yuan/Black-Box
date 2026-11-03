import { describe, expect, it } from 'vitest';
import type { ChatMessage, SessionStatus } from '../../stores/chatStore';
import type { ConversationMessage } from '../tauri-bridge';
import { buildConversationDisplayItems } from '../conversation-presentation';
import { buildConversationLinkAnchors } from '../conversation-link-anchors';
import { parseSessionMessages } from '../session-loader';

const receipt: ConversationMessage = {
  id: 'receipt-1', sourceId: 'source', targetId: 'target', text: 'Task', status: 'delivered', createdAt: 100,
};
const user = (id: string): ChatMessage => ({ id, role: 'user', type: 'text', content: id, timestamp: 1 });
const answer = (id: string): ChatMessage => ({ id, role: 'assistant', type: 'text', content: id, timestamp: 1, isFinalResponse: true });
const send = (id: string, message = receipt, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id, role: 'assistant', type: 'tool_use', content: '', timestamp: 1,
  toolName: 'mcp__blackbox_host__send_message', toolResultContent: JSON.stringify(message), ...extra,
});
const anchors = (messages: ChatMessage[], receipts = [receipt], status: SessionStatus = 'completed') =>
  buildConversationLinkAnchors(buildConversationDisplayItems(messages, status), 'source', receipts);

describe('conversation links belong to the sending reply', () => {
  it('keeps the card with its original reply when later unrelated turns arrive', () => {
    const messages = [user('u1'), send('send1'), answer('a1')];
    expect([...anchors(messages)]).toEqual([['a1', [receipt]]]);
    messages.push(user('u2'), answer('a2'), user('u3'), answer('a3'));
    expect([...anchors(messages)]).toEqual([['a1', [receipt]]]);
  });

  it('keeps sends to the same destination in different replies independent', () => {
    const second = { ...receipt, id: 'receipt-2', createdAt: 200 };
    const map = anchors([user('u1'), send('s1'), answer('a1'), user('u2'), send('s2', second), answer('a2')], [receipt, second]);
    expect([...map]).toEqual([['a1', [receipt]], ['a2', [second]]]);
  });

  it('moves pending cards from the tool group to the sending answer once it arrives', () => {
    const second = { ...receipt, id: 'receipt-2', targetId: 'target-2' };
    const third = { ...receipt, id: 'receipt-3', targetId: 'target-3' };
    const messages = [user('u1'), send('s1'), send('s2', second), send('s3', third)];
    expect([...anchors(messages, [receipt, second, third], 'running')]).toEqual([['s1', [receipt, second, third]]]);
    messages.push(answer('a1'));
    expect([...anchors(messages, [receipt, second, third], 'running')]).toEqual([['a1', [receipt, second, third]]]);
  });

  it('does not move an interrupted send to a later human or incoming-peer response', () => {
    const incoming = { ...user('peer'), content: '[Black Box conversation message]\nOther task', isSteer: true };
    const error = { ...answer('error'), isApiErrorMessage: true };
    expect([...anchors([user('u1'), send('s1'), error, incoming, answer('a2')])]).toEqual([['s1', [receipt]]]);
  });

  it('ignores status queries, quoted receipts, unbound panel sends and other sources', () => {
    const query = send('query', receipt, { toolName: 'mcp__blackbox_host__message_status' });
    const quoted = { ...answer('quoted'), content: JSON.stringify(receipt) };
    const forged = send('forged', { ...receipt, sourceId: 'other' });
    const other = { ...receipt, id: 'other-receipt', sourceId: 'other' };
    const hidden = send('subagent', receipt, { subAgentDepth: 1 });
    expect(anchors([user('u1'), query, forged, send('other-source', other), hidden, quoted], [receipt, other]).size).toBe(0);
  });

  it('does not duplicate an idempotent retry in a later turn', () => {
    expect([...anchors([user('u1'), send('s1'), answer('a1'), user('u2'), send('retry'), answer('a2')])])
      .toEqual([['a1', [receipt]]]);
  });

  it.each(['create_conversation', 'create_codex_conversation', 'reply_message', 'send_codex_message'])('anchors %s receipts as well', (name) => {
    const tool = send('s1', receipt, {
      toolName: `mcp__blackbox_host__${name}`,
      toolResultContent: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(receipt) }] }),
    });
    expect([...anchors([tool, answer('a1')])]).toEqual([['a1', [receipt]]]);
  });

  it('keeps each send beside the nearest visible answer within a turn', () => {
    const second = { ...receipt, id: 'receipt-2' };
    expect([...anchors([user('u1'), send('s1'), answer('a1'), send('s2', second), answer('a2')], [receipt, second])])
      .toEqual([['a1', [receipt]], ['a2', [second]]]);
  });

  it('reconstructs placement from native JSONL tool results after reload, without timestamp guessing', () => {
    const loaded = parseSessionMessages([
      { type: 'user', uuid: 'u1', timestamp: 1, message: { content: 'Send the task' } },
      { type: 'assistant', uuid: 's1', timestamp: 2, message: { content: [{ type: 'tool_use', id: 'tool1',
        name: 'mcp__blackbox_host__send_message', input: { session_id: 'target', message: 'Task', client_key: 'stable' } }] } },
      { type: 'user', uuid: 'result1', timestamp: 3, message: { content: [{ type: 'tool_result', tool_use_id: 'tool1',
        content: [{ type: 'text', text: JSON.stringify({ ...receipt, status: 'queued' }) }] }] } },
      { type: 'assistant', uuid: 'a1', timestamp: 4, message: { id: 'a1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sent.' }] } },
      { type: 'user', uuid: 'u2', timestamp: 5, message: { content: 'An unrelated question' } },
      { type: 'assistant', uuid: 'a2', timestamp: 6, message: { id: 'a2', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Later answer.' }] } },
    ]);
    const originalAnswer = loaded.messages.find((m) => m.content === 'Sent.')!;
    expect([...anchors(loaded.messages)]).toEqual([[originalAnswer.id, [receipt]]]);
    expect([...anchors(loaded.messages, [{ ...receipt, status: 'failed' }])])
      .toEqual([[originalAnswer.id, [{ ...receipt, status: 'failed' }]]]);
  });
});
