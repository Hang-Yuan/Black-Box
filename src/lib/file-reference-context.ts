import { ancestorResolutionBases, KNOWN_FILE_EXTENSIONS, parseFileReference,
  type ParsedFileReference } from '../stores/fileReveal';
import type { ChatMessage } from '../stores/chatStore';

/** Resolve a shortened citation from structured file-tool inputs preceding the
 * citing message. No shell parsing, transcript changes, or filesystem access.
 * Prefer the current turn; ambiguous paths and explicit absolute paths stay out
 * of this recovery route. The native click resolver still checks existence. */
export function conversationFileReferenceCandidates(
  reference: ParsedFileReference, messages: ChatMessage[], messageId?: string,
): ParsedFileReference[] {
  if (!messageId || reference.kind !== 'file') return [];
  const supplied = parseFileReference(reference.raw, { explicit: true });
  if (!supplied || /^(?:[/~]|[A-Za-z]:)/.test(supplied.path)
    || supplied.displayPath.replace(/\\/g, '/').split('/').includes('..')) return [];
  const end = messages.findIndex((message) => message.id === messageId);
  if (end < 0) return [];
  let start = end;
  while (start > 0) {
    const prior = messages[start - 1];
    if (prior.role === 'user' && prior.type === 'text') break;
    start -= 1;
  }
  const collect = (from: number, to: number) => {
    const paths = new Set<string>();
    for (let index = from; index < to; index += 1) {
      const message = messages[index];
      if (message.type !== 'tool_use' || message.isPartial
        || !/^(?:Read|Write|Edit|MultiEdit|NotebookEdit)$/.test(message.toolName || '')) continue;
      const input = message.toolInput?.file_path || message.toolInput?.notebook_path;
      if (typeof input !== 'string') continue;
      const file = parseFileReference(input, { basePath: message.cwd, explicit: true });
      if (file?.kind === 'file' && /^(?:\/|[A-Za-z]:\/)/.test(file.path)
        && file.path.endsWith(`/${supplied.path}`)) paths.add(file.path);
    }
    return paths;
  };
  let paths = collect(start, end);
  if (paths.size === 0) paths = collect(0, start);
  return paths.size === 1 ? [{ ...reference, path: [...paths][0] }] : [];
}

/** These are display hints, never filesystem access. Targets are checked only
 * after a deliberate click; an unambiguous location is required. */
export function fileReferenceContext(content: string, basePath: string, workspace: string): string[] {
  const prose = content.replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1\s*$/gm, '');
  const bases: string[] = [];
  for (const match of prose.matchAll(/`([^`\r\n]+[/\\])`/g)) {
    for (const base of [workspace, basePath]) {
      const ref = parseFileReference(match[1], { basePath: base, explicit: true });
      if (ref?.kind === 'folder') bases.push(ref.path);
    }
  }
  const locations: string[] = [];
  for (const match of prose.matchAll(/(?:桌面|Desktop)\s*(?:的\s*)?[「“"`]([^」”"`\r\n]+)[」”"`]\s*(?:文件夹|目录|folder)/gi)) {
    // The prose names one directory, not an arbitrary path with traversal.
    if (!/[/\\]/.test(match[1]) && !['.', '..'].includes(match[1])) {
      const ref = parseFileReference(`~/Desktop/${match[1]}/`, { basePath: basePath || workspace });
      if (ref) locations.push(ref.path);
    }
  }
  if (new Set(locations).size === 1) bases.push(locations[0]);
  return [...new Set(bases)];
}

/** Resolve "same name .pdf" only from an adjacent, complete file citation.
 * Standalone format labels remain code, and the persisted message is untouched. */
export function expandSameNameReferences(content: string): string {
  return content.split(/(^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\2\s*$)/gm)
    .filter((part) => part !== undefined && !/^(`{3,}|~{3,})$/.test(part))
    .map((part) => {
      if (/^\s*(`{3,}|~{3,})/.test(part)) return part;
      let previous = '';
      let previousEnd = -1000;
      return part.replace(/`([^`\r\n]+)`/g, (token, text: string, offset: number) => {
        if (/^\.[a-z0-9]+$/i.test(text) && KNOWN_FILE_EXTENSIONS.has(text.slice(1).toLowerCase())
          && /(?:同名|same name)\s*$/i.test(part.slice(Math.max(0, offset - 24), offset))
          && previous && offset - previousEnd < 180) {
          const path = previous.replace(/\.[^./\\]+$/, text);
          return `[${text}](<${path.replace(/</g, '%3C').replace(/>/g, '%3E')}>)`;
        }
        const ref = parseFileReference(text);
        if (ref?.kind === 'file' && /[^./\\]\.[^./\\]+$/.test(text)) {
          previous = text;
          previousEnd = offset + token.length;
        }
        return token;
      });
    }).join('');
}

export function fileReferenceCandidates(reference: ParsedFileReference, options: {
  contextualBases: string[]; basePath: string; workspace: string; sourcePath?: string;
}): ParsedFileReference[] {
  const { contextualBases, basePath, workspace, sourcePath } = options;
  const bases = [...contextualBases, ...ancestorResolutionBases(basePath, workspace), workspace];
  const isBare = !/[/\\]/.test(reference.displayPath);
  const candidates = [
    ...(!isBare ? [reference] : []),
    ...bases.filter(Boolean).map((base) => parseFileReference(reference.raw,
      { basePath: base, sourcePath, explicit: true })),
    reference,
  ].filter((value): value is ParsedFileReference => !!value);
  const seen = new Set<string>();
  return candidates.filter((value) => {
    if (seen.has(value.path)) return false;
    seen.add(value.path); return true;
  });
}
