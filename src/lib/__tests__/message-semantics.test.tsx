import { beforeEach, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseSessionMessages } from '../session-loader';
import { assistantMessageSemantics, findResultTextMessage, responseContextForEvent, type ResponseContext } from '../message-semantics';
import { buildConversationDisplayItems, isFirstVisibleAssistantTextInTurn } from '../conversation-presentation';
import { hasLeadResponseAfterLatestUser, sameTranscriptMessage } from '../live-transcript';
import { recordSessionStderr } from '../runtime-diagnostics';
import { useChatStore, type ChatMessage } from '../../stores/chatStore';
import { ProcessUpdateGroup } from '../../components/chat/ProcessUpdateGroup';
import { DiagnosticMessage } from '../../components/chat/DiagnosticMessage';
import { MessageBubble } from '../../components/chat/MessageBubble';
import { formatErrorForUser } from '../../hooks/useStreamProcessor';

const notification = (id: string, event = 'PROGRESS files=12') => ({
  type: 'user', uuid: `input-${id}`, promptId: `prompt-${id}`,
  origin: { kind: 'task-notification' }, promptSource: 'system', turnOrigin: 'task_notification',
  message: { content: `<task-notification>\n<task-id>monitor-1</task-id>\n<summary>Monitor event: "Task state"</summary>\n<event>${event}</event>\n</task-notification>` },
});
const assistant = (id: string, text: string, stop = 'end_turn') => ({
  type: 'assistant', uuid: `record-${id}`, timestamp: 20,
  message: { id, content: [{ type: 'text', text }], stop_reason: stop },
});
const human = { type: 'user', uuid: 'human', timestamp: 10, message: { content: 'Monitor the task' } };
const bubble = (id: string, content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id, role: 'assistant', type: 'text', timestamp: 1, content, ...extra,
});

describe('native response provenance', () => {
  it('collapses monitor replies and preserves the earlier answer and actual completion', () => {
    const loaded = parseSessionMessages([
      human, assistant('answer', 'I will notify you on completion.'),
      notification('12'), assistant('count12', 'File 12'),
      notification('13'), assistant('count13', 'File 13'),
      notification('done', 'COMMIT_RECEIPT status=completed'), assistant('done', 'Task completed. Here is the result.'),
    ]);
    const items = buildConversationDisplayItems(loaded.messages, 'completed');
    expect(items.filter((item) => item.kind === 'message').map((item: any) => item.msg.content))
      .toEqual(['Monitor the task', 'I will notify you on completion.', 'Task completed. Here is the result.']);
    expect(items.find((item) => item.kind === 'process_group')).toMatchObject({
      msgs: [{ responseContext: { kind: 'monitor-progress' } }, { responseContext: { kind: 'monitor-progress' } }],
    });
    const progress = loaded.messages.find((message) => message.content === 'File 12')!;
    expect(progress).toMatchObject({ nativeStopReason: 'end_turn', isFinalResponse: false,
      presentation: 'progress', responseContext: { triggerId: 'prompt-12', taskId: 'monitor-1' } });
  });

  it('retains provenance on duplicate/late records after a different trigger', () => {
    const loaded = parseSessionMessages([
      human, assistant('answer', 'Public answer'), notification('12'),
      assistant('count12', 'File 12'), assistant('answer', 'Public answer with a late supplement'),
      { ...human, uuid: 'human-2' }, assistant('count12', 'File 12'),
    ]);
    expect(loaded.messages.find((message) => message.id === 'answer_text_0')).toMatchObject({ isFinalResponse: true, responseContext: { kind: 'human' } });
    expect(loaded.messages.find((message) => message.id === 'count12_text_0')).toMatchObject({ isFinalResponse: false, responseContext: { kind: 'monitor-progress' } });
  });

  it('does not consume passive events, child inputs, queued input or tool results as a new turn', () => {
    const context: ResponseContext = { kind: 'human', triggerId: 'owned' };
    for (const event of [
      { type: 'system', subtype: 'task_progress' },
      { ...notification('12'), parent_tool_use_id: 'child' },
      { ...notification('12'), type: 'queue-operation', operation: 'enqueue' },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'PROGRESS files=12' }] } },
      { type: 'user', tool_use_result: {}, message: { content: 'Tool output' } },
    ]) expect(responseContextForEvent(event, context)).toBe(context);
    expect(responseContextForEvent({ ...human, message: { content: 'Explain this example: <task-notification>PROGRESS</task-notification>' } })?.kind).toBe('human');
  });

  it('recognizes consumed metadata notifications and leaves terminal/failure replies visible', () => {
    expect(responseContextForEvent({ ...notification('12'), isMeta: true })?.kind).toBe('monitor-progress');
    for (const event of ['FAILED: missing receipt', 'HOLDER_EXITED', 'LOCK_RELEASED', 'COMPLETED']) {
      const context = responseContextForEvent(notification(event, event));
      expect(assistantMessageSemantics(assistant('result', event), context).isFinalResponse).toBe(true);
    }
  });

  it('matches input UUID aliases without merging different prompts or notification tasks', () => {
    for (const kind of ['human', 'task-notification', 'monitor-progress'] as const) {
      const durable: ResponseContext = { kind, triggerId: 'prompt-1', inputUuid: 'input-1',
        ...(kind === 'human' ? {} : { taskId: 'task-1' }) };
      const message = bubble('answer', 'Same words', { responseContext: durable });
      expect(findResultTextMessage([message], 'Same words', { ...durable, triggerId: 'input-1', inputUuid: undefined }))
        .toBe(message);
      expect(findResultTextMessage([message], 'Same words', { ...durable, triggerId: 'prompt-2', inputUuid: 'input-2' }))
        .toBeUndefined();
      expect(findResultTextMessage([message], 'Same words', { ...durable, taskId: 'task-2' }))
        .toBeUndefined();
      expect(findResultTextMessage([message], 'Different words', durable)).toBeUndefined();
    }
  });
});

describe('diagnostics and process presentation', () => {
  it('shows compact refusal details once as plain text with a specific explanation', () => {
    const raw = 'Error during compaction: safeguards flagged this message. Details: `[reasoning_extraction]`\nMessage ID: msg_fixture';
    const html = renderToStaticMarkup(<DiagnosticMessage message={bubble('refusal', formatErrorForUser(raw), { isApiErrorMessage: true })} />);
    expect(html).toMatch(/上下文压缩未完成|Context compaction did not complete/);
    expect(html).toMatch(/模型安全检查|model safety check/);
    expect(html).toMatch(/会话记录仍保留|Conversation records are retained/);
    expect(html).toContain('Message ID: msg_fixture');
    expect(html).not.toContain('&lt;summary&gt;');
    expect(html.match(/<details/g)).toHaveLength(1);
    expect(html).toContain('role="alert"');
  });

  it('does not promote a failed local compact receipt to an answer even when the SDK marks it successful', () => {
    expect(assistantMessageSemantics({ type: 'result', subtype: 'success', is_error: false,
      local_command: 'compact', result: 'Error during compaction: refusal' }))
      .toMatchObject({ isApiErrorMessage: true, isFinalResponse: false, presentation: 'diagnostic' });
  });
  it('keeps synthetic errors visible as diagnostics, outside process groups and final receipts', () => {
    const loaded = parseSessionMessages([human,
      assistant('p1', 'Internal process one', 'tool_use'), assistant('p2', 'Internal process two', 'tool_use'),
      { ...assistant('err', 'Autocompact is thrashing: context refilled', 'stop_sequence'), isApiErrorMessage: true, error: 'invalid_request' },
    ]);
    const items = buildConversationDisplayItems(loaded.messages, 'error');
    expect(items[items.length - 1]).toMatchObject({ kind: 'message', msg: { isApiErrorMessage: true, isFinalResponse: false, presentation: 'diagnostic' } });
    expect(hasLeadResponseAfterLatestUser(loaded.messages)).toBe(false);
    const html = renderToStaticMarkup(<DiagnosticMessage message={loaded.messages[loaded.messages.length - 1]} />);
    expect(html).toContain('role="alert"');
    expect(html).toMatch(/<details[^>]*>/);
    expect(html).not.toContain('open=""');
    expect(html).not.toContain('avatar');
  });

  it('keeps failed result-only events diagnostic instead of promoting them to final answers', () => {
    expect(assistantMessageSemantics({ type: 'result', subtype: 'error_during_execution' })).toMatchObject({
      isApiErrorMessage: true, isFinalResponse: false, presentation: 'diagnostic',
    });
    const progress = responseContextForEvent(notification('12'));
    expect(assistantMessageSemantics({ type: 'result', subtype: 'success' }, progress)).toMatchObject({ presentation: 'progress', isFinalResponse: false });
  });

  it('collapses a single explicit progress record and the first streaming fragment', () => {
    for (const [messages, status] of [
      [[bubble('p', 'Process text', { presentation: 'progress' })], 'completed'],
      [[bubble('p', 'First streaming fragment')], 'running'],
    ] as const) expect(buildConversationDisplayItems(messages, status)[0].kind).toBe('process_group');
    const html = renderToStaticMarkup(<ProcessUpdateGroup messages={[bubble('p', 'PROCESS_SENTINEL')]} active />);
    expect(html).toContain('process-update-group');
    expect(html).not.toContain('PROCESS_SENTINEL');
  });

  it('does not resurrect cached private thinking and does not let diagnostics steal the answer avatar', () => {
    const items = buildConversationDisplayItems([
      bubble('private', 'PRIVATE_SENTINEL', { type: 'thinking' }),
      bubble('err', 'error', { isApiErrorMessage: true }),
      bubble('answer', 'Public answer', { isFinalResponse: true }),
    ], 'completed');
    expect(JSON.stringify(items)).not.toContain('PRIVATE_SENTINEL');
    expect(renderToStaticMarkup(<MessageBubble message={bubble('private', 'PRIVATE_SENTINEL', { type: 'thinking' })} />)).toBe('');
    expect(isFirstVisibleAssistantTextInTurn(items, 1)).toBe(true);
  });
});

describe('cache and stderr isolation', () => {
  beforeEach(() => useChatStore.setState({ tabs: new Map(), sessionCache: new Map() }));

  it('corrects an old cache final when disk provenance proves it was monitor progress', () => {
    const store = useChatStore.getState(); store.ensureTab('tab');
    store.addMessage('tab', bubble('count12_text_0', 'File 12', { isFinalResponse: true }));
    const durable = parseSessionMessages([notification('12'), assistant('count12', 'File 12')]).messages[0];
    expect(sameTranscriptMessage(store.getTab('tab')!.messages[0], durable)).toBe(false);
    store.updateMessage('tab', durable.id, durable);
    expect(buildConversationDisplayItems(store.getTab('tab')!.messages, 'completed')[0].kind).toBe('process_group');
    store.saveToCache('tab');
    expect(store.getTab('tab')!.messages[0].responseContext?.kind).toBe('monitor-progress');
  });

  it('keeps genuine final answers monotonic across incomplete duplicate snapshots', () => {
    const store = useChatStore.getState(); store.ensureTab('tab');
    store.addMessage('tab', bubble('answer', 'Public answer', { isFinalResponse: true }));
    store.updateMessage('tab', 'answer', { isFinalResponse: false, presentation: 'progress' });
    expect(store.getTab('tab')!.messages[0]).toMatchObject({ isFinalResponse: true, presentation: 'answer' });
  });

  it('records foreground and background stderr in their owning tabs without chat messages', () => {
    const store = useChatStore.getState(); store.ensureTab('front'); store.ensureTab('back');
    recordSessionStderr('front', '\u001b[31mfirst diagnostic\u001b[0m');
    recordSessionStderr('back', 'second diagnostic');
    recordSessionStderr(undefined, 'orphan');
    recordSessionStderr('missing', 'unowned');
    expect(store.getTab('front')?.messages).toEqual([]);
    expect(store.getTab('back')?.messages).toEqual([]);
    expect(store.getTab('front')?.sessionMeta.lastStderr).toBe('first diagnostic');
    expect(store.getTab('back')?.sessionMeta.lastStderr).toBe('second diagnostic');
    expect(store.getTab('missing')).toBeUndefined();
    recordSessionStderr('back', 'x'.repeat(10_000));
    expect(store.getTab('back')?.sessionMeta.lastStderr?.length).toBe(8_000);
  });

  it('resets monitor provenance before a newly submitted human input starts streaming', () => {
    const store = useChatStore.getState(); store.ensureTab('tab');
    store.setSessionMeta('tab', { responseContext: { kind: 'monitor-progress' }, lastStderr: 'old' });
    store.setSessionMeta('tab', { activeTurnInput: 'What happened?' });
    expect(store.getTab('tab')?.sessionMeta).toMatchObject({ responseContext: { kind: 'human' }, lastStderr: undefined });
  });
});
