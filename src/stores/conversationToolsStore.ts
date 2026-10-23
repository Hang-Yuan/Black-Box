import { create } from 'zustand';
import { bridge, type ConversationMessage } from '../lib/tauri-bridge';
import { useSessionStore } from './sessionStore';
import { deliverConversationMessage } from '../lib/conversation-message-delivery';

export const useConversationToolsStore = create<{
  messages: ConversationMessage[];
  codexConversations: Array<{ id: string; title: string; project: string }>;
  refreshCodexConversations: () => Promise<void>;
  error: string | null;
  refresh: () => Promise<void>;
}>()((set, get) => ({
  messages: [],
  codexConversations: [],
  refreshCodexConversations: async () => {
    if (!(await bridge.desktopBridgeStatus()).enabled) { set({ codexConversations: [] }); return; }
    const conversations: Array<{ id: string; title: string; project: string }> = [];
    let offset: number | null = 0;
    do {
      const page = await bridge.listCodexConversations('', offset);
      conversations.push(...page.conversations);
      offset = page.nextOffset;
    } while (offset !== null && conversations.length < 1000);
    set({ codexConversations: conversations });
  },
  error: null,
  refresh: async () => {
    try {
      const messages = await bridge.listConversationMessages();
      const seen = new Set(get().messages.map((message) => message.id));
      // Discover conversations created by a peer, without rescanning every
      // transcript on every tick for an old receipt whose target was removed.
      if (messages.some((message) => !seen.has(message.id)
        && !message.targetId.startsWith('codex:')
        && !useSessionStore.getState().sessions.some((s) => s.id === message.targetId))) {
        await useSessionStore.getState().fetchSessions();
      }
      set({ messages, error: null });
      if (!get().codexConversations.length && messages.some((m) => m.sourceId.startsWith('codex:') || m.targetId.startsWith('codex:'))) {
        await get().refreshCodexConversations();
      }
    } catch (error) { set({ error: String(error) }); }
  },
}));

export function startConversationMessageDelivery(): () => void {
  let stopped = false;
  let running = false;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      await useConversationToolsStore.getState().refresh();
      const messages = [...useConversationToolsStore.getState().messages].reverse();
      for (const message of messages) {
        if (stopped) break;
        if (message.status === 'queued') await deliverConversationMessage(message);
      }
    } catch (error) {
      useConversationToolsStore.setState({ error: String(error) });
    } finally { running = false; }
  };
  void tick();
  const timer = window.setInterval(() => void tick(), 2000);
  return () => { stopped = true; window.clearInterval(timer); };
}
