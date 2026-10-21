import type { ConversationMessage } from './tauri-bridge';

/** Receipt labels describe input delivery, never the completion of a task. */
export function conversationMessageStatus(message: ConversationMessage, zh: boolean): string {
  const labels: Record<string, [string, string]> = {
    queued: message.deliveryMode === 'queue' ? ['排队中', 'Queued'] : ['等待投递', 'Waiting to deliver'],
    dispatching: ['投递中', 'Delivering'],
    delivered: ['已投递', 'Delivered'],
    steered: ['已引导', 'Steered'],
    started: ['已启动', 'Started'],
    resumed: ['已续接', 'Resumed'],
    sent: ['已投递', 'Delivered'],
    failed: ['未投递', 'Not delivered'],
    uncertain: ['投递结果待核实', 'Check delivery outcome'],
    cancelled: ['已取消', 'Cancelled'],
  };
  const state = message.status === 'delivered' ? message.deliveryAction ?? 'delivered' : message.status;
  return labels[state]?.[zh ? 0 : 1] ?? state;
}
