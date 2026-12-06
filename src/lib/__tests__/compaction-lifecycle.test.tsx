import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { useStreamProcessor } from '../../hooks/useStreamProcessor';
import { useChatStore } from '../../stores/chatStore';
import { useSessionStore } from '../../stores/sessionStore';
import { useAgentStore } from '../../stores/agentStore';
import { ActivityIndicator } from '../../components/chat/ChatPanel';
import { projectCompactionEvent } from '../compaction-state';
import { bridge } from '../tauri-bridge';

vi.mock('../tauri-bridge', async (original) => {
  const actual = await original<typeof import('../tauri-bridge')>();
  return { ...actual, bridge: { ...actual.bridge, sendStdin: vi.fn(async () => {}), loadSession: vi.fn(async () => []),
    getSessionFileRevision: vi.fn(async () => ({ bytes: 0, modifiedMs: 1 })), listSessions: vi.fn(async () => []) } };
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

const start = { type: 'system', subtype: 'status', status: 'compacting', compact_output_chars: 0 };
const success = { type: 'system', subtype: 'status', status: null, compact_result: 'success' };
// Native CLI 2.1.330's refusal receipt has is_error:false and subtype:success.
const refusedResult = { type: 'result', local_command: 'compact', is_error: false, subtype: 'success',
  result: 'Error during compaction: API Error: safeguards flagged this message. Details: `[reasoning_extraction]`',
  num_turns: 0 };
// Captured from CLI 2.1.303 against the loopback synthetic provider. No model calls.
const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'compact-1',
  compact_metadata: { trigger: 'auto', pre_tokens: 180080, post_tokens: 570,
    cumulative_dropped_tokens: 179510, duration_ms: 38 } };

function send(tab: string, event: any) {
  const owned = { ...event, __stdinId: `pipe-${tab}`, __executionId: event.__executionId ?? 'process:1' };
  if (tab === 'front') processor.handleStreamMessage(owned);
  else processor.handleBackgroundStreamMessage(owned, tab);
}
function view(tab = 'front') {
  const state = useChatStore.getState().getTab(tab)!;
  return renderToStaticMarkup(<ActivityIndicator activityStatus={state.activityStatus}
    sessionStatus={state.sessionStatus} sessionMeta={state.sessionMeta} waitingFor={state.waitingFor}
    activeBackgroundCount={0} leadResponseFinished={false} />);
}

describe('native compaction lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-19T10:45:00Z'));
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    useChatStore.setState({ tabs: new Map(), sessionCache: new Map() });
    useSessionStore.setState({ selectedSessionId: 'front', stdinToTab: { 'pipe-front': 'front', 'pipe-back': 'back' }, sessions: [] });
    useAgentStore.getState().clearAgents();
    for (const id of ['front', 'back']) {
      const store = useChatStore.getState(); store.ensureTab(id);
      store.setSessionStatus(id, 'running'); store.setActivityStatus(id, { phase: 'thinking' });
      store.setSessionMeta(id, { stdinId: `pipe-${id}`, stdinReady: true, executionId: 'process:1',
        turnStartTime: Date.now() - 244 * 60_000, lastProgressAt: Date.now(), contextInputTokens: 180080 });
    }
    renderToStaticMarkup(<Harness />);
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it.each(['front', 'back'])('exposes %s compact phase without treating repeated heartbeats as output', (tab) => {
    const began = Date.now(); send(tab, start);
    for (let i = 0; i < 12; i++) { vi.advanceTimersByTime(30_000); send(tab, start); }
    const meta = useChatStore.getState().getTab(tab)!.sessionMeta;
    expect(meta.compaction).toMatchObject({ phase: 'compacting', startedAt: began, lastSignalAt: Date.now(), outputChars: 0 });
    expect(meta.lastProgressAt).toBe(began);
    expect(view(tab)).toMatch(/正在压缩上下文|Compacting context/);
    expect(view(tab)).toMatch(/未收到新增摘要文本|No new summary text/);
    expect(view(tab)).toContain('6m');
    expect(view(tab)).not.toContain('250m');
    expect(useChatStore.getState().getTab(tab)!.messages).toHaveLength(0);
  });

  it.each(['front', 'back'])('counts only increasing %s summary text as progress', (tab) => {
    send(tab, start); vi.advanceTimersByTime(180_000);
    send(tab, { ...start, compact_output_chars: 1234 }); const grew = Date.now();
    vi.advanceTimersByTime(30_000); send(tab, { ...start, compact_output_chars: 1234 });
    send(tab, { ...start, compact_output_chars: 1200 });
    send(tab, { type: 'system', subtype: 'api_retry', attempt: 1, error_status: 502 });
    const meta = useChatStore.getState().getTab(tab)!.sessionMeta;
    expect(meta.compaction).toMatchObject({ outputChars: 1234, lastOutputAt: grew });
    expect(meta.lastProgressAt).toBe(grew);
    expect(view(tab)).toContain('1,234');
    expect(view(tab)).not.toMatch(/未收到新增摘要文本|No new summary text/);
  });

  it.each(['front', 'back'])('records %s failure once and leaves recovery with the native runtime', (tab) => {
    send(tab, start);
    const failed = { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'Summary exceeded max_tokens' };
    send(tab, failed); send(tab, failed);
    const state = useChatStore.getState().getTab(tab)!;
    expect(state.sessionMeta.compaction).toMatchObject({ phase: 'failed', outcome: 'failed' });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({ role: 'system', presentation: 'diagnostic' });
    expect(state.messages[0].content).toContain('Summary exceeded max_tokens');
    expect(state.sessionStatus).toBe('running'); // failure is not permission to interrupt the task
  });

  it.each(['front', 'back'])('settles a refused native /compact on %s without a false final answer or duplicate error', (tab) => {
    const store = useChatStore.getState();
    store.addMessage(tab, { id: 'cmd', role: 'system', type: 'text', content: '/compact',
      commandType: 'processing', commandCompleted: false, timestamp: Date.now() });
    store.setSessionMeta(tab, { pendingCommandMsgId: 'cmd' });
    send(tab, start);
    send(tab, { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: refusedResult.result });
    send(tab, refusedResult);
    const state = store.getTab(tab)!;
    expect(state.sessionStatus).toBe('error');
    expect(state.sessionMeta).toMatchObject({ compaction: { phase: 'failed', outcome: 'failed' },
      contextInputTokens: 180080, stdinId: `pipe-${tab}` });
    expect(state.sessionMeta.pendingCommandMsgId).toBeUndefined();
    expect(state.messages.find(m => m.id === 'cmd')?.commandCompleted).toBe(true);
    expect(state.messages.filter(m => m.presentation === 'diagnostic')).toHaveLength(1);
    expect(state.messages.some(m => m.isFinalResponse)).toBe(false);
  });

  it.each(['front', 'back'])('recognizes a result-only compact failure on %s', (tab) => {
    send(tab, refusedResult);
    const state = useChatStore.getState().getTab(tab)!;
    expect(state.sessionStatus).toBe('error');
    expect(state.sessionMeta.compaction).toMatchObject({ phase: 'failed', outcome: 'failed' });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({ role: 'system', presentation: 'diagnostic' });
  });

  it.each(['front', 'back'])('restores the pending prompt after failed preflight compaction on %s without sending it or clearing occupancy', (tab) => {
    useChatStore.getState().setSessionMeta(tab, { preflightPrompt: 'Continue the existing task', recoveryPhase: 'compacting' });
    send(tab, start); send(tab, refusedResult);
    const state = useChatStore.getState().getTab(tab)!;
    expect(state.inputDraft).toBe('Continue the existing task');
    expect(state.sessionStatus).toBe('error');
    expect(state.sessionMeta.contextInputTokens).toBe(180080);
    expect(state.sessionMeta.preflightPrompt).toBeUndefined();
    expect(state.messages).toHaveLength(1);
    expect(bridge.sendStdin).not.toHaveBeenCalled();
  });

  it('keeps a quoted compaction error in an ordinary answer from changing session outcome', () => {
    send('front', { ...refusedResult, local_command: undefined });
    const state = useChatStore.getState().getTab('front')!;
    expect(state.sessionStatus).toBe('completed');
    expect(state.sessionMeta.compaction).toBeUndefined();
    expect(state.messages[0].isFinalResponse).toBe(true);
  });

  it.each(['front', 'back'])('uses the %s captured boundary before resuming, without zeroing context', (tab) => {
    send(tab, start); send(tab, success); send(tab, boundary);
    expect(useChatStore.getState().getTab(tab)!.sessionMeta).toMatchObject({
      compaction: { phase: 'resuming', outcome: 'success' }, contextInputTokens: 570 });
    send(tab, { type: 'stream_event', event: { type: 'message_start', message: { id: 'next',
      usage: { input_tokens: 1000, output_tokens: 0 } } } });
    expect(useChatStore.getState().getTab(tab)!.sessionMeta.compaction?.phase).toBe('finished');
    send(tab, success); send(tab, boundary);
    expect(useChatStore.getState().getTab(tab)!.sessionMeta.compaction?.phase).toBe('finished');
  });

  it('does not let a child compact reset the lead context or activity phase', () => {
    send('front', { ...start, parent_tool_use_id: 'child' });
    send('front', { ...boundary, parent_tool_use_id: 'child' });
    const meta = useChatStore.getState().getTab('front')!.sessionMeta;
    expect(meta.compaction).toBeUndefined(); expect(meta.contextInputTokens).toBe(180080);
  });
  it('ignores status from an already closed execution', () => {
    useChatStore.getState().setSessionMeta('front', { executionId: 'process:2', closedExecutionIds: ['process:1'] });
    send('front', start);
    expect(useChatStore.getState().getTab('front')!.sessionMeta.compaction).toBeUndefined();
  });
  it('does not let a late old answer finish a newer compaction', () => {
    useChatStore.getState().setSessionMeta('front', { executionId: 'process:2', closedExecutionIds: ['process:1'] });
    send('front', { ...start, __executionId: 'process:2' });
    send('front', { type: 'assistant', __executionId: 'process:1', message: { id: 'old', stop_reason: 'end_turn', content: [] } });
    expect(useChatStore.getState().getTab('front')!.sessionMeta.compaction?.phase).toBe('compacting');
  });
  it('does not invent an empty window when the native boundary omits occupancy', () => {
    send('front', start);
    send('front', { ...boundary, compact_metadata: { trigger: 'auto', pre_tokens: 180080 } });
    expect(useChatStore.getState().getTab('front')!.sessionMeta.contextInputTokens).toBeUndefined();
  });
  it('does not infer compact success from a following response without a receipt', () => {
    const first = projectCompactionEvent(undefined, start, 1000).state;
    const next = projectCompactionEvent(first, { type: 'assistant' }, 2000).state;
    expect(next).toMatchObject({ phase: 'finished', outcome: 'unknown' });
  });
  it('recognizes later boundaries on older CLIs without start statuses', () => {
    const first = projectCompactionEvent(undefined, boundary, 1000).state;
    const next = projectCompactionEvent(first, { ...boundary, uuid: 'compact-2' }, 2000).state;
    expect(next).toMatchObject({ startedAt: 1962, finishedAt: 2000, boundaryId: 'compact-2' });
  });
});
