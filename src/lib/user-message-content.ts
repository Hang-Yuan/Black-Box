import type { FileAttachment } from '../hooks/useFileAttachments';
import type { MessageAttachment, PendingUserMessage } from '../stores/chatStore';
import { unwrapInterruptedContinuationPrompt } from './interrupted-continuation';

const IMAGE_DETAIL_INSTRUCTION = 'Read the original for layout. For small text, read only the relevant original-resolution detail crops (source x/y coordinates in filenames):';
const isFilePath = (line: string) => line.startsWith('/') || /^[A-Za-z]:[\\/]/.test(line) || line.startsWith('\\\\');

function isGeneratedDetail(name: string, source: MessageAttachment): boolean {
  // createImageDetails retains the original stem; save_temp_file adds a
  // millisecond timestamp and counter. Dropped originals may live outside tmp.
  const detail = name.match(/^(.+)-detail-[1-9]\d*-x\d+-y\d+_\d{13,}\.png$/i);
  if (!detail) return false;
  const stem = source.name.replace(/\.[^.]+$/, '');
  return detail[1] === stem || detail[1] === stem.replace(/_\d{13,}$/, '');
}

/** Project the app's outbound attachment envelope without changing transport
 * bytes. Both ordinary user records and queued_command receipts use it. */
export function parseUserMessageContent(prompt: string): {
  content: string;
  attachments?: MessageAttachment[];
} {
  const content = unwrapInterruptedContinuationPrompt(prompt);
  const markers = [...content.matchAll(/(?:^|\r?\n)\[(?:附加的文件|Attached files)\]\r?\n/g)];
  for (const marker of markers.reverse()) {
    const lines = content.slice(marker.index! + marker[0].length)
      .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    // Do not eat user prose that merely discusses an attachment marker.
    if (!lines.length || !isFilePath(lines[0])
      || !lines.every((line) => isFilePath(line) || line === IMAGE_DETAIL_INSTRUCTION)) continue;
    const attachments: MessageAttachment[] = [];
    let detailSource: MessageAttachment | undefined;
    for (const path of lines) {
      if (path === IMAGE_DETAIL_INSTRUCTION) {
        const previous = attachments[attachments.length - 1];
        detailSource = previous?.isImage ? previous : undefined;
        continue;
      }
      const name = path.split(/[\\/]/).pop() || path;
      // Only the generated crop group immediately following our instruction
      // belongs to the preceding image. Similarly named user files stay visible.
      if (detailSource && isGeneratedDetail(name, detailSource)) {
        (detailSource.detailPaths ??= []).push(path);
        continue;
      }
      detailSource = undefined;
      attachments.push({ name, path, isImage: /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i.test(name) });
    }
    return { content: content.slice(0, marker.index).trimEnd(), attachments };
  }
  return { content };
}

/** Newly queued input keeps its authored text and original file metadata.
 * Legacy queue items can still be projected from the transport envelope. */
export function pendingMessagePresentation(item: PendingUserMessage) {
  const parsed = parseUserMessageContent(item.text);
  return {
    content: item.displayText ?? parsed.content,
    attachments: item.attachments ?? parsed.attachments,
  };
}

export function pendingMessageFiles(item: PendingUserMessage): FileAttachment[] {
  return item.attachments ?? (parseUserMessageContent(item.text).attachments ?? []).map((file) => ({
    ...file, id: `restored_${file.path}`, size: 0, type: '',
  }));
}
