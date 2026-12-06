import type { ChatMessage } from '../stores/chatStore';
import { sameAssistantTextRecord } from './message-semantics';
import { splitPeerMessageContent } from './peer-message-content';

export function liveTranscriptRevisionKey(revision: {
  bytes: number;
  modifiedMs: number;
}): string {
  return `${revision.bytes}:${revision.modifiedMs}`;
}

export function sameTranscriptMessage(left: ChatMessage, right: ChatMessage): boolean {
  return left.type === right.type
    && left.role === right.role
    && left.content === right.content
    && left.toolResultContent === right.toolResultContent
    && left.toolCompleted === right.toolCompleted
    && left.isFinalResponse === right.isFinalResponse
    && left.isApiErrorMessage === right.isApiErrorMessage
    && left.presentation === right.presentation
    && left.nativeStopReason === right.nativeStopReason
    && left.responseContext?.kind === right.responseContext?.kind
    && left.responseContext?.triggerId === right.responseContext?.triggerId
    && left.responseContext?.inputUuid === right.responseContext?.inputUuid
    && left.responseContext?.taskId === right.responseContext?.taskId
    && left.assistantRecordUuid === right.assistantRecordUuid
    && left.resolved === right.resolved
    && left.interactionState === right.interactionState
    && (left.type !== 'question' || JSON.stringify(left.questions) === JSON.stringify(right.questions))
    && left.cwd === right.cwd
    && Boolean(left.isSteer) === Boolean(right.isSteer)
    && left.steerState === right.steerState;
}

/** Match a durable record to its live row. Assistant wrappers retain their
 * UUID even when the SDK omits their API block index. User sends acquire their
 * native UUID after the optimistic bubble is rendered. */
export function findTranscriptMessageMatch(
  currentMessages: readonly ChatMessage[],
  durableMessage: ChatMessage,
  claimedMessageIds: ReadonlySet<string> = new Set(),
): ChatMessage | undefined {
  const exact = currentMessages.find((message) => message.id === durableMessage.id);
  if (exact) return exact;
  const assistant = currentMessages.find((message) => sameAssistantTextRecord(message, durableMessage));
  if (assistant) return assistant;
  if (durableMessage.role !== 'user' || durableMessage.type !== 'text') return undefined;

  // A peer send already has a durable receipt before Claude assigns its input
  // UUID. Busy turns can persist it much later, after an echo cleared the local
  // pending flag. Bind that one local projection by receipt, source and body;
  // never collapse a second native record or an ordinary repeated user input.
  const parts = splitPeerMessageContent(durableMessage.content);
  const peer = parts.length === 1 && parts[0].kind === 'peer' ? parts[0] : undefined;
  if (peer) {
    const local = currentMessages.find((message) => {
      if (claimedMessageIds.has(message.id) || message.id !== 'peer_' + peer.receiptId
        || message.role !== 'user' || message.type !== 'text'
        || (message.transcriptUuid && message.transcriptUuid !== durableMessage.id)) return false;
      const original = splitPeerMessageContent(message.content);
      return original.length === 1 && original[0].kind === 'peer'
        && original[0].receiptId === peer.receiptId && original[0].sourceId === peer.sourceId
        && original[0].content === peer.content;
    });
    if (local) return local;
  }

  const checkpointMatch = currentMessages.find((message) => (
    !claimedMessageIds.has(message.id)
    && (
      message.transcriptUuid === durableMessage.id
      || message.checkpointUuid === durableMessage.id
      || (durableMessage.checkpointUuid && message.checkpointUuid === durableMessage.checkpointUuid)
    )
  ));
  if (checkpointMatch) return checkpointMatch;

  // The CLI can echo a replayed user record before the JSONL monitor runs.
  // That echo clears awaitingPersistence even though the foreground bubble
  // still has Black Box's local msg_* id. Match that local projection by
  // content and send time, then bind the durable UUID below. Attachment paths
  // are intentionally excluded: image preprocessing rewrites the original
  // attachment into a copied source plus detail crops.
  const candidates = currentMessages.filter((message) => (
    !claimedMessageIds.has(message.id)
    && message.role === 'user'
    && message.type === 'text'
    && (!message.transcriptUuid || message.transcriptUuid === durableMessage.id)
    && (message.awaitingPersistence === true || message.id.startsWith('msg_'))
    && message.content === durableMessage.content
    && Math.abs((message.timestamp || 0) - (durableMessage.timestamp || 0)) <= 30_000
  ));
  return candidates.sort((left, right) => (
    Math.abs((left.timestamp || 0) - (durableMessage.timestamp || 0))
    - Math.abs((right.timestamp || 0) - (durableMessage.timestamp || 0))
  ))[0];
}

/** A persisted lead end-turn after the latest human input means the main reply
 * has finished even when asynchronous Agents still keep the CLI process open. */
export function hasLeadResponseAfterLatestUser(messages: readonly ChatMessage[]): boolean {
  let latestUserAt = 0;
  let latestLeadFinalAt = 0;
  let latestLeadErrorAt = 0;
  for (const message of messages) {
    if (message.role === 'user' && !message.isSteer) {
      latestUserAt = Math.max(latestUserAt, message.timestamp || 0);
    }
    if (
      message.role === 'assistant'
      && message.type === 'text'
      && message.isFinalResponse
      && message.responseContext?.kind !== 'monitor-progress'
      && (message.subAgentDepth ?? 0) === 0
    ) {
      latestLeadFinalAt = Math.max(latestLeadFinalAt, message.timestamp || 0);
    }
    if (
      message.role === 'assistant'
      && message.isApiErrorMessage
      && (message.subAgentDepth ?? 0) === 0
    ) {
      latestLeadErrorAt = Math.max(latestLeadErrorAt, message.timestamp || 0);
    }
  }
  return latestLeadFinalAt > 0
    && latestLeadFinalAt >= latestUserAt
    && latestLeadFinalAt > latestLeadErrorAt;
}
