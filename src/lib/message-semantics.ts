import type { ChatMessage } from '../stores/chatStore';
import { isForwardedSubagentEvent, messageTextContent } from './agent-lifecycle';
import { nativeCompactFailure } from './compaction-state';

/** The input that caused a reply, independent of the provider's stop reason. */
export interface ResponseContext {
  kind: 'human' | 'task-notification' | 'monitor-progress';
  triggerId?: string;
  /** JSONL promptId and the SDK's replayed user UUID can name the same input. */
  inputUuid?: string;
  taskId?: string;
}

export type MessagePresentation = 'progress' | 'answer' | 'diagnostic';

export function logicalAssistantMessageId(event: any): string | undefined {
  const id = typeof event?.message?.id === 'string' ? event.message.id.trim() : '';
  if (id) return id;
  return typeof event?.uuid === 'string' && event.uuid.trim() ? event.uuid : undefined;
}

/** Native JSONL may store one API block per wrapper. Its array index is then
 * zero, but apiBlockIndex still identifies the slot in the full SDK message. */
export function assistantTextMessageId(event: any, blockIndex: number): string | undefined {
  const id = logicalAssistantMessageId(event);
  if (!id) return undefined;
  const offset = Number.isInteger(event?.apiBlockIndex) && event.apiBlockIndex >= 0
    ? event.apiBlockIndex : 0;
  return `${id}_text_${offset + blockIndex}`;
}

/** SDK serialization can omit apiBlockIndex while retaining the JSONL UUID.
 * A wrapper with multiple text blocks cannot give that UUID to a single row. */
export function assistantTextRecordUuid(event: any): string | undefined {
  return typeof event?.uuid === 'string' && event.uuid.trim()
    && Array.isArray(event.message?.content)
    && event.message.content.filter((block: any) => block?.type === 'text').length === 1
    ? event.uuid : undefined;
}

export function sameAssistantTextRecord(
  left: Pick<ChatMessage, 'role' | 'type' | 'assistantRecordUuid'>,
  right: Pick<ChatMessage, 'role' | 'type' | 'assistantRecordUuid'>,
): boolean {
  return left.role === 'assistant' && right.role === 'assistant'
    && left.type === 'text' && right.type === 'text'
    && Boolean(left.assistantRecordUuid)
    && left.assistantRecordUuid === right.assistantRecordUuid;
}

function sameResponseInput(left?: ResponseContext, right?: ResponseContext): boolean {
  if (left?.kind !== right?.kind || left?.taskId !== right?.taskId) return false;
  const leftIds = [left?.triggerId, left?.inputUuid].filter(Boolean);
  const rightIds = [right?.triggerId, right?.inputUuid].filter(Boolean);
  return (leftIds.length === 0 && rightIds.length === 0)
    || leftIds.some((id) => rightIds.includes(id));
}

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
  const inputUuid = typeof event.uuid === 'string' && event.uuid !== triggerId
    ? event.uuid : undefined;
  if (notification || systemNotification) {
    const taskId = /<task-id>\s*([^<]+)<\/task-id>/i.exec(text)?.[1]?.trim();
    const monitor = /<summary>\s*Monitor event:/i.test(text);
    const progress = /<event>\s*PROGRESS(?:\b|[=:_])/i.test(text);
    return {
      kind: monitor && progress ? 'monitor-progress' : 'task-notification',
      ...(triggerId ? { triggerId } : {}),
      ...(inputUuid ? { inputUuid } : {}),
      ...(taskId ? { taskId } : {}),
    };
  }
  // Hidden continuation/control records do not start a human reply.
  if (!text || text.startsWith('<') || event.isMeta || event.isCompactSummary
    || event.promptSource === 'system') return current;
  return { kind: 'human', ...(triggerId ? { triggerId } : {}), ...(inputUuid ? { inputUuid } : {}) };
}

export function assistantMessageSemantics(event: any, responseContext?: ResponseContext) {
  const result = event?.type === 'result';
  const isApiErrorMessage = event?.isApiErrorMessage === true
    || Boolean(nativeCompactFailure(event))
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
    return message.content === text && sameResponseInput(message.responseContext, context)
      ? message : undefined;
  }
  return undefined;
}
