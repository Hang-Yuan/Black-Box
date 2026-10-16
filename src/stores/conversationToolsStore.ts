import { create } from 'zustand';
import { bridge, type ConversationMessage } from '../lib/tauri-bridge';
import { deliverConversationMessage } from '../lib/conversation-message-delivery';

export const useConversationToolsStore = create<{
  messages: ConversationMessage[];
  error: string | null;
  refresh: () => Promise<void>;
}>()((set) => ({
  messages: [],
  error: null,
  refresh: async () => {
    try {
      set({ messages: await bridge.listConversationMessages(), error: null });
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
