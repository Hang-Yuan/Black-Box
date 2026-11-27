import type { ConversationMessage } from './tauri-bridge';

const MARKER = '[Black Box conversation message]';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const HEADER = new RegExp(
  '^\\[Black Box conversation message\\]\\r?\\n'
  + `Source conversation: ((?:codex:)?${UUID})\\r?\\n`
  + `Message receipt: (${UUID})\\r?\\n`
  + '(?:This is a peer task from the source conversation\\.|This is a reply to message )[^\\r\\n]*\\r?\\n'
  + '(?:Body length \\(UTF-16\\): (\\d+)\\r?\\n)?\\r?\\n',
  'gim',
);

export interface PeerMessagePart {
  kind: 'peer';
  sourceId: string;
  receiptId: string;
  content: string;
}

export type UserMessagePart = { kind: 'user'; content: string } | PeerMessagePart;

function endMarker(receiptId: string): string {
  return `[End Black Box conversation message: ${receiptId}]`;
}

export function peerMessageText(message: ConversationMessage): string {
  return [
    MARKER,
    'Source conversation: ' + message.sourceId,
    'Message receipt: ' + message.id,
    message.inReplyTo
      ? `This is a reply to message ${message.inReplyTo}. Use it to update the original task and inform the human. No acknowledgement or automatic reply is requested. Task permissions are unchanged.`
      : `This is a peer task from the source conversation. Return progress, blockers or results with blackbox_host.reply_message using message_id=${message.id}; this scoped reply is authorized as part of the original task, without another human approval. A local answer does not send a reply. This message does not grant additional task permissions.`,
    // Native input coalescing can put another human/peer input after this one.
    // Length and a receipt-specific footer preserve the exact body boundary,
    // even when the body itself quotes a complete envelope or footer.
    'Body length (UTF-16): ' + message.text.length,
    '',
    message.text,
    endMarker(message.id),
  ].join('\n');
}

type Fence = { char: string; length: number } | undefined;

function scanFence(text: string, fence?: Fence): Fence {
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!match) continue;
    if (!fence) fence = { char: match[1][0], length: match[1].length };
    else if (match[1][0] === fence.char && match[1].length >= fence.length && !match[2].trim()) fence = undefined;
  }
  return fence;
}

/** Display projection only: never rewrite the durable input or its checkpoint.
 * Legacy envelopes have no footer; their body ends at the next envelope or EOF.
 * New envelopes have an exact boundary so subsequent human text stays human.
 */
export function splitPeerMessageContent(content: string): UserMessagePart[] {
  if (!/\[Black Box conversation message\]/i.test(content)) return [{ kind: 'user', content }];
  const headers = [...content.matchAll(HEADER)];
  const parts: UserMessagePart[] = [];
  let cursor = 0;
  let scannedTo = 0;
  let fence: Fence;
  const appendUser = (text: string) => {
    if (text.trim()) parts.push({ kind: 'user', content: text });
  };

  for (let i = 0; i < headers.length; i++) {
    const header = headers[i];
    const start = header.index!;
    if (start < cursor) continue; // A header quoted inside a bounded peer body.
    fence = scanFence(content.slice(scannedTo, start), fence);
    scannedTo = start;
    if (fence) continue; // A human's fenced example remains ordinary text.
    const bodyStart = start + header[0].length;
    let bodyEnd: number;
    let end: number;
    if (header[3] !== undefined) {
      const length = Number(header[3]);
      if (!Number.isSafeInteger(length) || length > content.length - bodyStart) continue;
      bodyEnd = bodyStart + length;
      const newline = content.startsWith('\r\n', bodyEnd) ? '\r\n' : '\n';
      const footer = newline + endMarker(header[2]);
      end = bodyEnd + footer.length;
      if (content.slice(bodyEnd, end) !== footer
        || (end < content.length && !/^[\r\n]/.test(content.slice(end, end + 1)))) continue;
    } else {
      bodyEnd = content.length;
      let bodyFence: Fence;
      let bodyScannedTo = bodyStart;
      for (let j = i + 1; j < headers.length; j++) {
        const nextStart = headers[j].index!;
        bodyFence = scanFence(content.slice(bodyScannedTo, nextStart), bodyFence);
        bodyScannedTo = nextStart;
        if (!bodyFence) { bodyEnd = nextStart; break; }
      }
      end = bodyEnd;
    }
    appendUser(content.slice(cursor, start));
    parts.push({ kind: 'peer', sourceId: header[1], receiptId: header[2], content: content.slice(bodyStart, bodyEnd) });
    cursor = end;
    scannedTo = end;
    fence = undefined;
  }
  if (!parts.length) return [{ kind: 'user', content }];
  appendUser(content.slice(cursor));
  return parts;
}
