import type { ConversationMessage } from './tauri-bridge';

/** Explain pending transport blockers without presenting them as task progress. */
export function conversationDeliveryWait(message: ConversationMessage, zh: boolean): { label: string; preview: string } | null {
  if (!['queued', 'dispatching'].includes(message.status) || !message.targetId.startsWith('codex:') || !message.detail) return null;
  const detail = message.detail;
  const result = (cn: string, en: string, cnDetail: string, enDetail: string) => ({
    label: zh ? cn : en, preview: zh ? cnDetail : enDetail,
  });
  if (detail.includes('preparing native handoff')) return result('正在后台投递', 'Delivering in background',
    '正在保存消息并恢复目标会话', 'Saving the message and resuming the target conversation');
  if (detail.startsWith('Codex background delivery:')) return result('已进入 Codex 队列', 'Queued in Codex',
    '消息已保存到 Codex；目标空闲后处理，收到接收回执才算已投递', 'Saved in Codex; processed when the recipient is idle. Delivery requires an acceptance receipt.');
  if (detail.startsWith('Codex background wake pending:')) return result('后台唤醒待重试', 'Background wake retrying',
    '消息已保留，将自动重试唤醒目标会话', 'The message is retained; waking the target conversation will retry automatically');
  if (detail.startsWith('Codex direct delivery:')) return result('等待当前回合接收', 'Waiting for the active turn',
    '消息已保留，当前回合可接收时自动引导', 'The message is retained and will steer the active turn when it can accept input');
  if (message.status !== 'queued') return null;
  if (detail.includes('needs to be loaded') || detail.includes('needs background resume')) return result('正在恢复目标会话', 'Resuming target conversation',
    '会话恢复后自动继续投递', 'Delivery continues automatically after the conversation resumes');
  if (detail.includes('waiting for an interaction') || detail.includes('busy or waiting for approval')) return result(
    '等待对方接收', 'Waiting for the recipient', '目标会话忙碌或待处理，消息仍未投递', 'The recipient is busy or needs attention; the message is not delivered');
  if (detail.includes('desktop is not available')) return result('等待连接 Codex', 'Waiting for Codex',
    '打开 Codex 后会自动重试', 'Delivery will retry when Codex is available');
  if (detail.includes('frame size')) return result('投递受阻', 'Delivery blocked',
    '目标会话状态超出连接组件上限，请更新 Black Box', 'The conversation exceeds the bridge limit; update Black Box');
  if (detail.includes('unsupported') || detail.includes('Unsupported')) return result('连接版本不兼容', 'Bridge version incompatible',
    '请更新 Black Box 后重试连接', 'Update Black Box before retrying the connection');
  return result('连接受阻，等待重试', 'Connection blocked; retrying',
    '消息仍未投递，连接恢复后会自动重试', 'The message is not delivered; it will retry when the connection recovers');
}

/** Receipt labels describe input delivery, never the completion of a task. */
export function conversationMessageStatus(message: ConversationMessage, zh: boolean): string {
  const wait = conversationDeliveryWait(message, zh);
  if (wait) return wait.label;
  const labels: Record<string, [string, string]> = {
    preparing: ['正在整理任务组', 'Preparing task group'],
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
