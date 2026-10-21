import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { useStreamProcessor } from '../../hooks/useStreamProcessor';
import { useChatStore } from '../../stores/chatStore';
import { useSessionStore } from '../../stores/sessionStore';
import { useAgentStore } from '../../stores/agentStore';
import { parseSessionMessages } from '../session-loader';
import { reconcileDurableSessionTranscript } from '../live-transcript-sync';
import { isOpenInteraction, latestOpenInteraction } from '../interaction-state';
import { MessageBubble } from '../../components/chat/MessageBubble';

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

import { ActivityIndicator } from '../../components/chat/ChatPanel';
import { QuestionCard } from '../../components/chat/QuestionCard';
const questions = [{ header: 'Scope', question: 'Which scope?', multiSelect: false,
  options: [{ label: 'Current', description: 'Current workspace' }, { label: 'All', description: 'All workspaces' }] }];
const question = { type: 'assistant', uuid: 'question-record', timestamp: 100,
  message: { id: 'question-message', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions } }] } };
const permission = { type: 'blackbox_permission_request', request_id: 'control-1',
  tool_name: 'AskUserQuestion', tool_use_id: 'q1', input: { questions } };
const result = (error = false) => ({ type: 'user', timestamp: 200, message: {
  content: [{ type: 'tool_result', tool_use_id: 'q1', is_error: error,
    content: error ? 'Interrupted by user' : 'User answered the questions' }],
} });

function send(tab: string, event: any) {
  const withOwner = { ...event, __stdinId: `pipe-${tab}` };
  if (tab === 'front') processor.handleStreamMessage(withOwner);
  else processor.handleBackgroundStreamMessage(withOwner, tab);
}

describe('question lifecycle across stream, disk sync, and reload', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    useChatStore.setState({ tabs: new Map(), sessionCache: new Map() });
    useSessionStore.setState({ selectedSessionId: 'front', stdinToTab: { 'pipe-front': 'front', 'pipe-back': 'back' },
      sessions: ['front', 'back'].map((id) => ({ id, path: `/tmp/${id}.jsonl`, project: '/fixture',
        projectDir: '-fixture', modifiedAt: 1, preview: '', cliResumeId: id })) });
    useAgentStore.getState().clearAgents();
    for (const id of ['front', 'back']) {
      const store = useChatStore.getState();
      store.ensureTab(id);
      store.setSessionStatus(id, 'running');
      store.setSessionMeta(id, { stdinId: `pipe-${id}`, stdinReady: true });
    }
    native.loadSession.mockResolvedValue([question]);
    renderToStaticMarkup(<Harness />);
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it.each(['front', 'back'])('keeps %s options answerable during repeated JSONL reconciliation', async (tab) => {
    send(tab, question);
    send(tab, permission);
    for (let i = 0; i < 3; i++) await reconcileDurableSessionTranscript(tab);
    const state = useChatStore.getState().getTab(tab)!;
    expect(state.messages.filter((m) => m.type === 'question')).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({ resolved: false, interactionState: 'pending', questions,
      owner: { tabId: tab, stdinId: `pipe-${tab}` }, permissionData: { requestId: 'control-1' } });
    expect(state.waitingFor).toBe('question');
    const html = renderToStaticMarkup(<QuestionCard message={state.messages[0]} />);
    expect(html).toContain('Which scope?');
    expect(html).toContain('ask-question-option-0-0');
    expect(html).not.toContain('已响应');
    expect(html).not.toContain('Responded');
  });

  it.each(['sending', 'resolved'] as const)('keeps live %s state when disk has not flushed a result', async (state) => {
    send('front', question); send('front', permission);
    useChatStore.getState().setInteractionState('front', 'q1', state);
    await reconcileDurableSessionTranscript('front');
    expect(useChatStore.getState().getTab('front')!.messages[0].interactionState).toBe(state);
  });

  it.each(['front', 'back'])('hydrates %s missing questions without losing the control handle', async (tab) => {
    send(tab, { ...permission, input: {} });
    send(tab, question);
    await reconcileDurableSessionTranscript(tab);
    expect(useChatStore.getState().getTab(tab)!.messages[0]).toMatchObject({
      resolved: false, questions, permissionData: { requestId: 'control-1' } });
  });

  it.each(['front', 'back'])('reopens %s historical question only on a new live control request', (tab) => {
    useChatStore.getState().addMessage(tab, parseSessionMessages([question]).messages[0]);
    send(tab, permission);
    expect(useChatStore.getState().getTab(tab)!.messages[0]).toMatchObject({ resolved: false, interactionState: 'pending' });
    useChatStore.getState().setInteractionState(tab, 'q1', 'resolved');
    send(tab, permission); // a duplicate must not ask twice
    expect(useChatStore.getState().getTab(tab)!.messages[0].resolved).toBe(true);
    send(tab, { ...permission, request_id: 'control-2' });
    expect(useChatStore.getState().getTab(tab)!.messages[0]).toMatchObject({ resolved: false, interactionState: 'pending' });
  });

  it.each([false, true])('settles only from a matching tool result (error=%s)', async (error) => {
    send('front', question); send('front', permission);
    const other = result(); other.message.content[0].tool_use_id = 'other';
    native.loadSession.mockResolvedValue([question, other]);
    await reconcileDurableSessionTranscript('front');
    expect(useChatStore.getState().getTab('front')!.waitingFor).toBe('question');
    native.loadSession.mockResolvedValue([question, result(error)]);
    await reconcileDurableSessionTranscript('front');
    const state = useChatStore.getState().getTab('front')!;
    expect(state.messages[0]).toMatchObject({ toolCompleted: true, resolved: !error,
      interactionState: error ? 'expired' : 'resolved' });
    expect(state.waitingFor).toBeUndefined();
  });

  it('shows unanswered history with the original question and no success badge', () => {
    const card = parseSessionMessages([question]).messages[0];
    expect(card).toMatchObject({ resolved: false, interactionState: 'expired' });
    const html = renderToStaticMarkup(<QuestionCard message={card} />);
    expect(html).toContain('Which scope?');
    expect(html).not.toContain('ask-question-confirm');
    expect(html).not.toContain('已响应');
    expect(html).not.toContain('Responded');
  });

  it.each(['front', 'back'])('expires a cancelled %s control without a success badge', (tab) => {
    send(tab, question); send(tab, permission);
    send(tab, { type: 'blackbox_control_request_cancelled', request_id: 'control-1' });
    expect(useChatStore.getState().getTab(tab)!.messages[0]).toMatchObject({ resolved: false, interactionState: 'expired' });
    expect(useChatStore.getState().getTab(tab)!.waitingFor).toBeUndefined();
    const state = useChatStore.getState().getTab(tab)!;
    expect(latestOpenInteraction(state.messages)).toBeNull();
    expect(state.messages.some(isOpenInteraction)).toBe(false);
    const history = renderToStaticMarkup(<MessageBubble message={state.messages[0]} />);
    expect(history).toContain('closed-question');
    expect(history).toContain('Which scope?');
    expect(history).not.toContain('ask-question-confirm');
    expect(history).not.toMatch(/<details[^>]*\sopen/);
    send(tab, { ...permission, request_id: 'control-2' });
    expect(latestOpenInteraction(useChatStore.getState().getTab(tab)!.messages)?.id).toBe('q1');
  });

  it('ignores cancelled history while preserving an older live request', () => {
    send('front', question); send('front', permission);
    const current = useChatStore.getState().getTab('front')!.messages[0];
    const expired = { ...current, id: 'old', interactionState: 'expired' as const, resolved: false };
    expect(latestOpenInteraction([current, expired])).toBe(current);
    const reloaded = parseSessionMessages([question, result(true)]).messages;
    expect(latestOpenInteraction(reloaded)).toBeNull();
    expect(renderToStaticMarkup(<MessageBubble message={reloaded[0]} />)).toContain('closed-question');
  });
});


describe('activity display while awaiting the user', () => {
  it('shows waiting instead of a 244-minute thinking or stall indicator', () => {
    const now = Date.now();
    const html = renderToStaticMarkup(<ActivityIndicator activityStatus={{ phase: 'thinking' }}
      sessionStatus="running" waitingFor="question" activeBackgroundCount={0} leadResponseFinished={false}
      sessionMeta={{ turnStartTime: now - 244 * 60_000, lastProgressAt: now - 243 * 60_000 }} />);
    expect(html).toMatch(/等待你回答|Waiting for your answer/);
    expect(html).not.toMatch(/无进展|possibly stalled|定位约束|Locating constraints/);
  });
  it('still warns when a running task has no progress and no unanswered interaction', () => {
    const now = Date.now();
    const html = renderToStaticMarkup(<ActivityIndicator activityStatus={{ phase: 'thinking' }}
      sessionStatus="running" activeBackgroundCount={0} leadResponseFinished={false}
      sessionMeta={{ turnStartTime: now - 244 * 60_000, lastProgressAt: now - 243 * 60_000 }} />);
    expect(html).toMatch(/无进展|possibly stalled/);
    expect(html).not.toMatch(/定位约束|Locating constraints/);
  });
});
