import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { useStreamProcessor } from '../../hooks/useStreamProcessor';
import { useChatStore } from '../../stores/chatStore';
import { useSessionStore } from '../../stores/sessionStore';
import { useAgentStore } from '../../stores/agentStore';
import { parseSessionMessages } from '../session-loader';
import { reconcileDurableSessionTranscript } from '../live-transcript-sync';

const native = vi.hoisted(() => ({
  loadSession: vi.fn(async (): Promise<any[]> => []),
  getSessionFileRevision: vi.fn(async () => ({ bytes: 100, modifiedMs: 1 })),
  listSessions: vi.fn(async () => []),
}));
vi.mock('../tauri-bridge', async (original) => {
  const actual = await original<typeof import('../tauri-bridge')>();
  return { ...actual, bridge: { ...actual.bridge, ...native } };
});

let processor: ReturnType<typeof useStreamProcessor>;
function Harness() {
  processor = useStreamProcessor({
    exitPlanModeSeenRef: { current: false }, silentRestartRef: { current: false },
    handleSubmitRef: { current: () => undefined }, handleStderrLineRef: { current: () => undefined },
    lastStderrRef: { current: '' }, setInputSync: () => undefined,
  });
  return null;
}
const notice = { type: 'user', uuid: 'notice', promptId: 'monitor-prompt', turnOrigin: 'task_notification',
  message: { content: '<task-notification><task-id>monitor</task-id><summary>Monitor event: task</summary><event>PROGRESS files=12</event></task-notification>' } };
const answer = { type: 'assistant', uuid: 'record', timestamp: 50,
  message: { id: 'answer', stop_reason: 'end_turn', content: [{ type: 'text', text: 'File 12' }] } };

describe('live, background and durable message routing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    useChatStore.setState({ tabs: new Map(), sessionCache: new Map() });
    useSessionStore.setState({ selectedSessionId: 'front', stdinToTab: { 'pipe-front': 'front', 'pipe-back': 'back' }, sessions: [] });
    useAgentStore.getState().clearAgents();
    for (const tab of ['front', 'back']) {
      useChatStore.getState().ensureTab(tab);
      useChatStore.getState().setSessionMeta(tab, { stdinId: `pipe-${tab}`, stdinReady: true });
    }
    renderToStaticMarkup(<Harness />);
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('uses the same provenance in the foreground, background and JSONL reload', () => {
    processor.handleStreamMessage({ ...notice, __stdinId: 'pipe-front' });
    processor.handleStreamMessage({ ...answer, __stdinId: 'pipe-front' });
    processor.handleBackgroundStreamMessage({ ...notice, __stdinId: 'pipe-back' }, 'back');
    processor.handleBackgroundStreamMessage({ ...answer, __stdinId: 'pipe-back' }, 'back');
    const durable = parseSessionMessages([notice, answer]).messages[0];
    for (const id of ['front', 'back']) {
      const live = useChatStore.getState().getTab(id)!.messages.find((m) => m.id === 'answer_text_0');
      expect(live).toMatchObject({ content: durable.content, responseContext: durable.responseContext,
        presentation: 'progress', nativeStopReason: 'end_turn', isFinalResponse: false });
    }
  });

  it('keeps API errors diagnostic in both routes and preserves successful result-only answers', () => {
    for (const id of ['front', 'back']) {
      const send = (event: any) => id === 'front'
        ? processor.handleStreamMessage({ ...event, __stdinId: `pipe-${id}` })
        : processor.handleBackgroundStreamMessage({ ...event, __stdinId: `pipe-${id}` }, id);
      send({ ...answer, isApiErrorMessage: true });
      const messages = useChatStore.getState().getTab(id)!.messages;
      expect(messages[messages.length - 1]).toMatchObject({ presentation: 'diagnostic', isFinalResponse: false });
      send({ type: 'result', subtype: 'success', uuid: 'result', result: 'Public final' });
      expect(useChatStore.getState().getTab(id)!.messages.find((m) => m.content === 'Public final'))
        .toMatchObject({ isFinalResponse: true, presentation: 'answer' });
    }
  });

  it('does not attach a system notification UUID to the latest human file checkpoint', () => {
    const store = useChatStore.getState();
    store.addMessage('front', { id: 'human', role: 'user', type: 'text', content: 'Start', timestamp: 1, checkpointUuid: 'human-checkpoint' });
    processor.handleStreamMessage({ ...notice, __stdinId: 'pipe-front' });
    expect(store.getTab('front')!.messages[0].checkpointUuid).toBe('human-checkpoint');
  });

  it('finalizes sanitized assistant text without duplicating a matching result in either route', () => {
    for (const id of ['front', 'back']) {
      const send = (event: any) => id === 'front'
        ? processor.handleStreamMessage({ ...event, __stdinId: `pipe-${id}` })
        : processor.handleBackgroundStreamMessage({ ...event, __stdinId: `pipe-${id}` }, id);
      send({ type: 'user', uuid: 'human', message: { content: 'Start' } });
      send({ ...answer, message: { ...answer.message, stop_reason: null,
        content: [{ type: 'text', text: '<result>Public final</result>' }] } });
      send({ type: 'result', uuid: 'result', subtype: 'success', result: '<result>Public final</result>' });
      const replies = useChatStore.getState().getTab(id)!.messages.filter((message) => message.role === 'assistant');
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({ content: 'Public final', isFinalResponse: true, presentation: 'answer',
        responseContext: { kind: 'human', triggerId: 'human' } });
    }
  });

  it('does not reclassify an earlier human final when a monitor result repeats its text', () => {
    const store = useChatStore.getState();
    store.addMessage('front', { id: 'earlier', role: 'assistant', type: 'text', content: 'File 12', timestamp: 1,
      isFinalResponse: true, presentation: 'answer', responseContext: { kind: 'human', triggerId: 'human' } });
    processor.handleStreamMessage({ ...notice, __stdinId: 'pipe-front' });
    processor.handleStreamMessage({ type: 'result', uuid: 'monitor-result', subtype: 'success', result: 'File 12', __stdinId: 'pipe-front' });
    expect(store.getTab('front')!.messages[0]).toMatchObject({ isFinalResponse: true, presentation: 'answer' });
    expect(store.getTab('front')!.messages[1]).toMatchObject({ isFinalResponse: false, presentation: 'progress' });
  });

  it('repairs an already-rendered legacy final from the durable trigger metadata', async () => {
    useSessionStore.setState({ sessions: [{ id: 'front', cliResumeId: 'front', path: '/fixture/session.jsonl', project: '/fixture', projectDir: '/fixture', modifiedAt: 1, preview: '' }] });
    const store = useChatStore.getState();
    store.addMessage('front', { id: 'answer_text_0', role: 'assistant', type: 'text', content: 'File 12', timestamp: 50, isFinalResponse: true });
    native.loadSession.mockResolvedValueOnce([notice, answer]);
    await reconcileDurableSessionTranscript('front');
    expect(store.getTab('front')!.messages[0]).toMatchObject({ presentation: 'progress', isFinalResponse: false, responseContext: { kind: 'monitor-progress' } });
  });
});
