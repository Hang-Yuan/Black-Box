import { beforeEach, describe, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({
  registerConversationDraft: vi.fn(async (_id: string, _project: string) => {}),
  discardConversationDraft: vi.fn(async (_id: string) => {}),
  listSessions: vi.fn(async () => [] as any[]),
}));
vi.mock('../tauri-bridge', () => ({ bridge: api }));
import { persistConversationDraft, discardConversationDraft } from '../conversation-drafts';
import { useSessionStore } from '../../stores/sessionStore';
const id = '10000000-0000-4000-8000-000000000001';

describe('discoverable empty conversations', () => {
  beforeEach(() => { vi.clearAllMocks(); useSessionStore.setState({ sessions: [], selectedSessionId: null }); });
  it('serializes create, cwd update and discard in user order', async () => {
    let release!: () => void;
    api.registerConversationDraft.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const first = persistConversationDraft(id, '/first');
    const second = persistConversationDraft(id, '/second');
    const discard = discardConversationDraft(id);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(api.registerConversationDraft).toHaveBeenCalledTimes(1);
    expect(api.discardConversationDraft).not.toHaveBeenCalled();
    release(); await Promise.all([first, second, discard]);
    expect(api.registerConversationDraft).toHaveBeenNthCalledWith(2, id, '/second');
    expect(api.discardConversationDraft).toHaveBeenCalledWith(id);
    expect(api.registerConversationDraft.mock.invocationCallOrder[1]).toBeLessThan(api.discardConversationDraft.mock.invocationCallOrder[0]);
  });
  it('leaves temporary fork drafts to native identity adoption', async () => {
    await persistConversationDraft('draft_pending_fork', '/first');
    expect(api.registerConversationDraft).not.toHaveBeenCalled();
  });
  it('finishes durable removal before the caller can refresh the sidebar', async () => {
    const row = { id, path: '', cliResumeId: null, project: '/isolated', projectDir: '-isolated', modifiedAt: 1, preview: '' };
    useSessionStore.setState({ sessions: [row] });
    let release!: () => void;
    api.discardConversationDraft.mockImplementationOnce(() => new Promise<void>((resolve) => {
      release = () => { api.listSessions.mockResolvedValue([]); resolve(); };
    }));
    api.listSessions.mockResolvedValue([row]);
    const removed = useSessionStore.getState().removeDraft(id);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(useSessionStore.getState().sessions).toHaveLength(1);
    release(); await removed;
    await useSessionStore.getState().fetchSessions();
    expect(useSessionStore.getState().sessions).toEqual([]);
  });
  it('does not mistake a persisted empty conversation UUID for a native resume credential', async () => {
    api.listSessions.mockResolvedValue([{ id, path: '', cliResumeId: null, project: '/isolated',
      projectDir: '-isolated', modifiedAt: 1, preview: 'Review' }]);
    await useSessionStore.getState().fetchSessions();
    expect(useSessionStore.getState().sessions[0].cliResumeId).toBeNull();
    api.listSessions.mockResolvedValue([{ ...useSessionStore.getState().sessions[0], path: '/native.jsonl', cliResumeId: id }]);
    await useSessionStore.getState().fetchSessions();
    expect(useSessionStore.getState().sessions).toHaveLength(1);
    expect(useSessionStore.getState().sessions[0].cliResumeId).toBe(id);
  });
});
