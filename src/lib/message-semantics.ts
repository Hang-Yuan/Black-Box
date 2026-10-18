import type { ChatMessage } from '../stores/chatStore';
import { isForwardedSubagentEvent, messageTextContent } from './agent-lifecycle';

/** The input that caused a reply, independent of the provider's stop reason. */
export interface ResponseContext {
  kind: 'human' | 'task-notification' | 'monitor-progress';
  triggerId?: string;
  taskId?: string;
}

export type MessagePresentation = 'progress' | 'answer' | 'diagnostic';

/** Only consumed root inputs change the context. Passive task_progress events,
 * queued inputs and child/tool results must not relabel an in-flight answer. */
export function responseContextForEvent(
  event: any,
  current?: ResponseContext,
): ResponseContext | undefined {
  if (isForwardedSubagentEvent(event)
    || !['user', 'human'].includes(event?.type)) return current;
  if (['tool_use_result', 'toolUseResult', 'tool_result', 'toolResult']
    .some((key) => Object.prototype.hasOwnProperty.call(event, key))) return current;
  const blocks = event.message?.content;
  if (Array.isArray(blocks) && blocks.some((block: any) => block?.type === 'tool_result')) return current;
  const text = messageTextContent(event).trim();
  const notification = /^<task-notification\b[^>]*>[\s\S]*<\/task-notification>\s*$/i.test(text);
  const systemNotification = event.turnOrigin === 'task_notification'
    || event.origin?.kind === 'task-notification';
  const triggerId = event.promptId || event.prompt_id || event.uuid;
  if (notification || systemNotification) {
    const taskId = /<task-id>\s*([^<]+)<\/task-id>/i.exec(text)?.[1]?.trim();
    const monitor = /<summary>\s*Monitor event:/i.test(text);
    const progress = /<event>\s*PROGRESS(?:\b|[=:_])/i.test(text);
    return {
      kind: monitor && progress ? 'monitor-progress' : 'task-notification',
      ...(triggerId ? { triggerId } : {}),
      ...(taskId ? { taskId } : {}),
    };
  }
  // Hidden continuation/control records do not start a human reply.
  if (!text || text.startsWith('<') || event.isMeta || event.isCompactSummary
    || event.promptSource === 'system') return current;
  return { kind: 'human', ...(triggerId ? { triggerId } : {}) };
}

export function assistantMessageSemantics(event: any, responseContext?: ResponseContext) {
  const result = event?.type === 'result';
  const isApiErrorMessage = event?.isApiErrorMessage === true
    || (result && (event.is_error === true || event.subtype !== 'success'));
  const nativeStopReason: string | undefined = result && !isApiErrorMessage
    ? 'end_turn' : event?.message?.stop_reason ?? undefined;
  const isFinalResponse = !isApiErrorMessage && nativeStopReason === 'end_turn'
    && responseContext?.kind !== 'monitor-progress';
  const presentation: MessagePresentation | undefined = isApiErrorMessage ? 'diagnostic'
    : responseContext?.kind === 'monitor-progress' ? 'progress'
      : isFinalResponse ? 'answer'
        : nativeStopReason === 'tool_use' || event?.message?.stop_reason === null ? 'progress'
          : undefined;
  return { isApiErrorMessage, isFinalResponse, nativeStopReason, presentation, responseContext };
}

/** A native final is monotonic, except when authoritative provenance establishes
 * that it belongs to a monitor update or a diagnostic rather than a user answer. */
export function mergeMessageSemantics(previous: ChatMessage, incoming: Partial<ChatMessage>) {
  const responseContext = incoming.responseContext ?? previous.responseContext;
  const isApiErrorMessage = previous.isApiErrorMessage === true || incoming.isApiErrorMessage === true
    ? true : incoming.isApiErrorMessage ?? previous.isApiErrorMessage;
  const diagnostic = isApiErrorMessage || incoming.presentation === 'diagnostic'
    || previous.presentation === 'diagnostic';
  const isFinalResponse = diagnostic || responseContext?.kind === 'monitor-progress'
    ? false : previous.isFinalResponse || incoming.isFinalResponse;
  return {
    responseContext,
    isApiErrorMessage,
    nativeStopReason: incoming.nativeStopReason ?? previous.nativeStopReason,
    isFinalResponse,
    presentation: diagnostic ? 'diagnostic' as const
      : responseContext?.kind === 'monitor-progress' ? 'progress' as const
        : isFinalResponse ? 'answer' as const
          : incoming.presentation ?? previous.presentation,
  };
}

export function isDiagnosticMessage(message: ChatMessage): boolean {
  return message.isApiErrorMessage === true || message.presentation === 'diagnostic'
    || (message.role === 'system' && !message.commandType);
}

export function isProgressMessage(message: ChatMessage): boolean {
  return !isDiagnosticMessage(message) && (message.responseContext?.kind === 'monitor-progress'
    || (!message.isFinalResponse && message.presentation === 'progress'));
}

/** A result can finalize its latest assistant text, never an older answer that
 * happens to contain the same words in a different notification/human turn. */
export function findResultTextMessage(
  messages: readonly ChatMessage[], text: string, context?: ResponseContext,
): ChatMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user') return undefined;
    if (message.role !== 'assistant' || message.type !== 'text' || (message.subAgentDepth ?? 0) > 0) continue;
    const source = message.responseContext;
    return message.content === text && source?.kind === context?.kind
      && source?.triggerId === context?.triggerId && source?.taskId === context?.taskId
      ? message : undefined;
  }
  return undefined;
}
