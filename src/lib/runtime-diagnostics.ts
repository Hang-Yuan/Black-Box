import { useChatStore } from '../stores/chatStore';
import { stripAnsi } from './strip-ansi';

/** All stderr listeners, including background sessions, use this bounded log
 * sink. Stderr is never an assistant message or a successful final response. */
export function recordSessionStderr(tabId: string | undefined, line: string): string {
  const clean = stripAnsi(line).trim();
  if (clean && tabId && useChatStore.getState().getTab(tabId)) {
    useChatStore.getState().setSessionMeta(tabId, { lastStderr: clean.slice(-8_000) });
  }
  return clean;
}

export function runtimeDiagnosticKind(content: string, error: boolean) {
  if (/Autocompact is thrashing/i.test(content)) return 'compact' as const;
  if (/Error during compaction:|上下文压缩失败|Context compaction failed/i.test(content)) return 'compactFailed' as const;
  if (/^\s*\[stderr\]/i.test(content)) return 'log' as const;
  return error ? 'error' as const : 'info' as const;
}

/** Older messages store formatErrorForUser's Markdown wrapper. The diagnostic
 * card already provides a details disclosure; show its raw payload as text. */
export function runtimeDiagnosticDetails(content: string): string {
  const wrapped = /^[\s\S]*?\n\n<details>\n<summary>[^\n]*<\/summary>\n\n```\n([\s\S]*)\n```\n\n<\/details>\s*$/.exec(content);
  return wrapped?.[1] ?? content;
}
