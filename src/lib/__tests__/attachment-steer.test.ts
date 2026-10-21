import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSessionMessages } from '../session-loader';
import { reconcileDurableSessionTranscript } from '../live-transcript-sync';
import { bridge } from '../tauri-bridge';
import { useChatStore } from '../../stores/chatStore';
import { useSessionStore } from '../../stores/sessionStore';
import { drainPendingQueueAfterSettlement, markStdinReady } from '../../hooks/useStreamProcessor';
import { parseUserMessageContent, pendingMessagePresentation } from '../user-message-content';
import { buildInterruptedContinuationPrompt } from '../interrupted-continuation';
import { handleProcessExitFinalize } from '../sessionLifecycle';

const text = 'The screenshot is ready';
const timestamp = Date.parse('2026-10-18T08:45:09.848Z');
const original = '/workspace/.blackbox/tmp/image_17923131058620.png';
const crop = '/workspace/.blackbox/tmp/image-detail-1-x0-y0_17923131058771.png';
const prompt = `${text}\n\n[Attached files]\n${original}\nRead the original for layout. For small text, read only the relevant original-resolution detail crops (source x/y coordinates in filenames):\n${crop}`;
const queuedRecord = (body = prompt, uuid = 'native-steer', at = timestamp) => ({
  type: 'attachment', uuid, timestamp: at,
  attachment: { type: 'queued_command', commandMode: 'prompt', prompt: body, timestamp: at },
});
const file = {
  id: 'file-1', name: 'image.png', path: original, size: 100, type: 'image/png',
  isImage: true, preview: 'data:image/png;base64,abc', detailPaths: [crop],
};

describe('attachment transport stays out of user messages', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('window', {});
    useChatStore.setState({ tabs: new Map(), sessionCache: new Map() });
    useSessionStore.setState({ sessions: [], selectedSessionId: null });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('hydrates an image steer once, without queue operations or transport prose', () => {
    const loaded = parseSessionMessages([
      { type: 'queue-operation', operation: 'enqueue', content: prompt },
      queuedRecord(),
      { type: 'queue-operation', operation: 'remove', content: prompt },
    ]).messages;
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({ content: text, isSteer: true, steerState: 'sent' });
    expect(loaded[0].attachments?.map((item) => item.path)).toEqual([original]);
    expect(loaded[0].attachments?.[0].detailPaths).toEqual([crop]);
    expect(loaded[0].checkpointUuid).toBeUndefined();
  });

  it.each(['user', 'steer'])('retains attachment-only %s messages on reload', (kind) => {
    const imageOnly = `\n\n[Attached files]\n${original}`;
    const record = kind === 'steer' ? queuedRecord(imageOnly) : {
      type: 'user', uuid: 'native-user', timestamp, message: { content: imageOnly },
    };
    expect(parseSessionMessages([record]).messages).toEqual([
      expect.objectContaining({ content: '', attachments: [expect.objectContaining({ path: original })] }),
    ]);
  });

  it('reconciles repeated image steers one-to-one and keeps the local previews', async () => {
    const sessionId = 'image-steers';
    useSessionStore.setState({ sessions: [{
      id: sessionId, path: '/tmp/attachment-steer.jsonl', project: '/workspace',
      projectDir: '-workspace', modifiedAt: 1, preview: 'Attachment steer', cliResumeId: sessionId,
    }] });
    const chat = useChatStore.getState();
    chat.ensureTab(sessionId);
    for (let i = 0; i < 2; i++) {
      chat.addMessage(sessionId, {
        id: `msg_local_${i}`, role: 'user', type: 'text', content: text,
        timestamp: timestamp + i * 5_000, isSteer: true, steerState: 'sent',
        awaitingPersistence: true, attachments: [file],
      });
    }
    vi.spyOn(bridge, 'getSessionFileRevision').mockResolvedValue({ bytes: 200, modifiedMs: 300 });
    vi.spyOn(bridge, 'loadSession').mockResolvedValue([
      queuedRecord(prompt, 'native-0'), queuedRecord(prompt, 'native-1', timestamp + 5_000),
    ]);
    await reconcileDurableSessionTranscript(sessionId);
    const second = await reconcileDurableSessionTranscript(sessionId);
    const messages = chat.getTab(sessionId)!.messages;
    expect(messages).toHaveLength(2);
    expect(second?.changed).toBe(false);
    for (const message of messages) {
      expect(message.content).toBe(text);
      expect(message.attachments).toEqual([file]);
      expect(message.awaitingPersistence).toBe(false);
      expect(message.checkpointUuid).toBeUndefined();
    }
  });

  it('sends the full queued payload while showing only the submitted text and image', () => {
    const chat = useChatStore.getState();
    chat.ensureTab('queue');
    chat.setSessionMeta('queue', { stdinId: 'stdin-1' });
    chat.addPendingMessage('queue', prompt, {
      enqueueStdinId: 'stdin-1', displayText: text, attachments: [file],
    });
    const send = vi.spyOn(bridge, 'sendStdin').mockResolvedValue(undefined);
    expect(drainPendingQueueAfterSettlement({ tabId: 'queue', stdinId: 'stdin-1', wasStopping: false })).toBe(true);
    expect(send).toHaveBeenCalledWith('stdin-1', prompt);
    expect(chat.getTab('queue')!.messages).toEqual([
      expect.objectContaining({ content: text, attachments: [file], awaitingPersistence: true }),
    ]);
  });

  it('restores queued text and file metadata independently after ownership changes', () => {
    const chat = useChatStore.getState();
    chat.ensureTab('queue');
    chat.setInputDraft('queue', 'New draft');
    chat.addPendingMessage('queue', prompt, {
      enqueueStdinId: 'old-stdin', displayText: text, attachments: [file],
    });
    expect(drainPendingQueueAfterSettlement({ tabId: 'queue', stdinId: 'new-stdin', wasStopping: false })).toBe(false);
    expect(chat.getTab('queue')!.inputDraft).toBe(`New draft\n\n${text}`);
    expect(chat.getTab('queue')!.pendingAttachments).toEqual([file]);
  });

  it('flushes an image steer after startup without exposing or altering its payload', async () => {
    const chat = useChatStore.getState();
    chat.ensureTab('startup');
    chat.setSessionMeta('startup', {
      stdinId: 'startup-stdin', pendingReadyMessage: { stdinId: 'startup-stdin', text: 'Initial prompt' },
    });
    chat.addPendingMessage('startup', prompt, {
      kind: 'steer', enqueueStdinId: 'startup-stdin', displayText: text, attachments: [file],
    });
    expect(pendingMessagePresentation(chat.getTab('startup')!.pendingUserMessages[0]))
      .toEqual({ content: text, attachments: [file] });
    const send = vi.spyOn(bridge, 'sendStdin').mockResolvedValue(undefined);
    markStdinReady('startup', 'startup-stdin', undefined);
    await vi.waitFor(() => expect(chat.getTab('startup')!.messages).toHaveLength(1));
    expect(send.mock.calls).toEqual([['startup-stdin', 'Initial prompt'], ['startup-stdin', prompt]]);
    expect(chat.getTab('startup')!.messages[0]).toMatchObject({
      content: text, attachments: [file], isSteer: true, steerState: 'sent', awaitingPersistence: true,
    });
  });

  it.each(['startup', 'queue'])('restores the image and authored draft when %s send fails', async (mode) => {
    const chat = useChatStore.getState();
    chat.ensureTab(mode);
    chat.addPendingMessage(mode, prompt, {
      enqueueStdinId: 'failed-stdin', kind: mode === 'startup' ? 'steer' : 'user',
      displayText: text, attachments: [file],
    });
    vi.spyOn(bridge, 'sendStdin').mockRejectedValue(new Error('write failed'));
    if (mode === 'startup') markStdinReady(mode, 'failed-stdin', undefined);
    else drainPendingQueueAfterSettlement({ tabId: mode, stdinId: 'failed-stdin', wasStopping: false });
    await vi.waitFor(() => expect(chat.getTab(mode)!.sessionStatus).toBe('error'));
    expect(chat.getTab(mode)!.inputDraft).toBe(text);
    expect(chat.getTab(mode)!.pendingAttachments).toEqual([file]);
    expect(chat.getTab(mode)!.messages.filter((message) => message.role === 'user')).toEqual([]);
  });

  it('unwraps interrupted image steers through the same presentation path', () => {
    expect(parseSessionMessages([
      queuedRecord(buildInterruptedContinuationPrompt('Previous partial answer', prompt)),
    ]).messages[0]).toMatchObject({ content: text, attachments: [
      expect.objectContaining({ path: original, detailPaths: [crop] }),
    ] });
  });

  it('handles CRLF and Windows paths without eating ordinary attachment-related prose', () => {
    expect(parseUserMessageContent('Look\r\n\r\n[附加的文件]\r\nC:\\images\\test.png\r\n\\\\server\\share\\note.txt'))
      .toMatchObject({ content: 'Look', attachments: [
        { name: 'test.png', path: 'C:\\images\\test.png', isImage: true },
        { name: 'note.txt', path: '\\\\server\\share\\note.txt', isImage: false },
      ] });
    const literal = 'Discuss this label:\n[Attached files]\nNo attachments were sent.';
    expect(parseUserMessageContent(literal)).toEqual({ content: literal });
  });

  it('keeps manually attached crop-like names and subsequent original files visible', () => {
    expect(parseUserMessageContent(`[Attached files]\n${crop}`).attachments?.map((item) => item.path))
      .toEqual([crop]);
    const parsed = parseUserMessageContent(`${prompt}\n/workspace/another-original.png`);
    expect(parsed.attachments?.map((item) => item.path)).toEqual([original, '/workspace/another-original.png']);
    expect(parsed.attachments?.[0].detailPaths).toEqual([crop]);
  });

  it.each([
    '/workspace/.blackbox/tmp/FDE-工程师职级与招聘标准 (2)_17923131058620.png',
    '/Users/example/Desktop/FDE-工程师职级与招聘标准 (2).png',
    'C:\\Users\\example\\Desktop\\FDE-工程师职级与招聘标准 (2).png',
  ])('groups named screenshot crops after reloading original %s', (source) => {
    const details = Array.from({ length: 24 }, (_, i) =>
      `/workspace/.blackbox/tmp/FDE-工程师职级与招聘标准 (2)-detail-${i + 1}-x${i * 960}-y0_17923131058771.png`);
    const body = `Read these screenshots\n\n[Attached files]\n${source}\nRead the original for layout. For small text, read only the relevant original-resolution detail crops (source x/y coordinates in filenames):\n${details.join('\n')}\n/workspace/second.png`;
    for (const record of [
      { type: 'user', uuid: 'named-image', timestamp, message: { content: body } },
      queuedRecord(body),
    ]) {
      const loaded = parseSessionMessages([record]).messages[0];
      expect(loaded.content).toBe('Read these screenshots');
      expect(loaded.attachments?.map((item) => item.path)).toEqual([source, '/workspace/second.png']);
      expect(loaded.attachments?.[0].detailPaths).toEqual(details);
    }
  });

  it('does not fold unrelated or manually attached detail-like filenames', () => {
    const unrelated = '/workspace/other-detail-1-x0-y0_17923131058771.png';
    const sameStem = '/workspace/.blackbox/tmp/image-detail-1-x0-y0_17923131058771.png';
    expect(parseUserMessageContent(`[Attached files]\n${original}\n${sameStem}`).attachments).toHaveLength(2);
    expect(parseUserMessageContent(`${prompt}\n${unrelated}`).attachments?.map((item) => item.path))
      .toEqual([original, unrelated]);
  });

  it('restores an unsent image queue on process exit without losing the existing draft', () => {
    const chat = useChatStore.getState();
    chat.ensureTab('exit');
    chat.setSessionMeta('exit', { stdinId: 'exit-stdin' });
    useSessionStore.getState().registerStdinTab('exit-stdin', 'exit');
    vi.spyOn(useSessionStore.getState(), 'fetchSessions').mockResolvedValue(undefined);
    chat.setInputDraft('exit', 'New draft');
    chat.addPendingMessage('exit', prompt, { displayText: text, attachments: [file] });
    handleProcessExitFinalize('exit-stdin');
    expect(chat.getTab('exit')!.inputDraft).toBe(`New draft\n\n${text}`);
    expect(chat.getTab('exit')!.pendingAttachments).toEqual([file]);
    expect(chat.getTab('exit')!.pendingUserMessages).toEqual([]);
  });
});
