import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { conversationFileReferenceCandidates, expandSameNameReferences, fileReferenceCandidates, fileReferenceContext } from '../file-reference-context';
import type { ChatMessage } from '../../stores/chatStore';
import { parseFileReference } from '../../stores/fileReveal';
import { MarkdownRenderer } from '../../components/shared/MarkdownRenderer';

const native = vi.hoisted(() => ({
  resolveFileReference: vi.fn(), readFileTree: vi.fn(async () => []),
  searchFileTree: vi.fn(async () => ({ matches: [], truncated: false })),
  getFileSize: vi.fn(async () => { throw new Error('missing'); }),
  readFileContent: vi.fn(async () => '# Manual'), readFileBase64: vi.fn(async () => 'data:application/pdf;base64,JVBERg=='),
}));
vi.mock('../tauri-bridge', () => ({ bridge: native }));
import { useFileStore } from '../../stores/fileStore';

const root = '/Users/test/workspace';
const folder = '/Users/test/Desktop/现场 技术验证_10.21';
const name = '00_现场调研手册_内部版_10.21.1.md';
const content = `放在桌面「现场 技术验证_10.21」文件夹，有两种格式：\n- \`${name}\`\n- 同名 \`.pdf\`，A4。`;

describe('chat file citations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    native.resolveFileReference.mockResolvedValue(null);
    useFileStore.setState({ tree: [], rootPath: root, selectedFile: null,
      fileContent: null, editContent: null, expandedFolders: new Set() });
  });

  it('recovers a Desktop folder explicitly named in prose before searching the workspace', async () => {
    const contextualBases = fileReferenceContext(content, root, root);
    expect(contextualBases).toEqual([folder]);
    const ref = parseFileReference(name, { basePath: root })!;
    const candidates = fileReferenceCandidates(ref, { contextualBases, basePath: root, workspace: root });
    native.resolveFileReference.mockResolvedValue({ path: `${folder}/${name}`, candidate_index: 0, is_dir: false });
    const resolved = await useFileStore.getState().resolveFileReference(ref, root, candidates, 'chat');
    expect(resolved?.path).toBe(`${folder}/${name}`);
    expect(native.resolveFileReference.mock.calls[0][0][0]).toBe(`${folder}/${name}`);
    expect(native.searchFileTree).not.toHaveBeenCalled();
    // Context menu resolution must not switch the preview or launch anything.
    expect(useFileStore.getState().selectedFile).toBeNull();
    await useFileStore.getState().openFileReference(resolved!, root);
    expect(useFileStore.getState().fileContent).toBe('# Manual');
  });

  it('makes same-name PDF point to the complete filename; bare extensions stay ordinary text', () => {
    const expanded = expandSameNameReferences(content);
    expect(expanded).toContain(`[.pdf](<${name.replace(/\.md$/, '.pdf')}>)`);
    expect(parseFileReference('.pdf')).toBeNull();
    expect(parseFileReference('.env')).not.toBeNull();
    expect(parseFileReference('./.pdf')).not.toBeNull();
    expect(expandSameNameReferences('输出 `.pdf` 格式')).toBe('输出 `.pdf` 格式');
    const html = renderToStaticMarkup(<MarkdownRenderer content={content} basePath={root} />);
    expect(html).toContain(`${name.replace(/\.md$/, '.pdf')}`);
    expect(html).toContain('aria-haspopup="menu"');
    expect(native.resolveFileReference).not.toHaveBeenCalled();
  });

  it('preserves fenced samples and refuses ambiguous or traversing prose locations', () => {
    const fenced = `\`\`\`md\n${content}\n\`\`\``;
    expect(expandSameNameReferences(fenced)).toBe(fenced);
    expect(fileReferenceContext(fenced, root, root)).toEqual([]);
    expect(fileReferenceContext('桌面「one」文件夹，桌面「two」文件夹', root, root)).toEqual([]);
    expect(fileReferenceContext('桌面「../private」文件夹', root, root)).toEqual([]);
  });

  it('opens encoded Chinese paths and keeps line/anchor navigation', async () => {
    const path = `${folder}/手册 文件.md`;
    const ref = parseFileReference(`file://${encodeURI(path)}#L12`, { explicit: true })!;
    native.resolveFileReference.mockResolvedValue({ path, candidate_index: 0, is_dir: false });
    await useFileStore.getState().openFileReference(ref, root);
    expect(native.readFileContent).toHaveBeenCalledWith(path);
    expect(useFileStore.getState().previewLocation?.line).toBe(12);
  });

  it('does not swallow permission errors or fall back to a different file', async () => {
    native.resolveFileReference.mockRejectedValue(new Error('Permission denied'));
    await expect(useFileStore.getState().openFileReference(`${folder}/${name}`, root)).rejects.toThrow('Permission denied');
    expect(native.searchFileTree).not.toHaveBeenCalled();
    expect(useFileStore.getState().selectedFile).toBeNull();
  });

  it('uses the written file identity for a shortened citation without scanning a large workspace', async () => {
    const short = 'FDE_Methodology/FDE通用现场调研手册_10.24.md';
    const path = `${root}/Workspace/Projects/FDE/${short}`;
    const messages: ChatMessage[] = [
      { id: 'user', role: 'user', type: 'text', content: 'Make a handbook', timestamp: 1 },
      { id: 'write', role: 'assistant', type: 'tool_use', content: '', timestamp: 2,
        toolName: 'Write', toolInput: { file_path: path } },
      { id: 'reply', role: 'assistant', type: 'text', content: `\`${short}\``, timestamp: 3 },
    ];
    const ref = parseFileReference(`${short}#L12`, { basePath: root })!;
    const known = conversationFileReferenceCandidates(ref, messages, 'reply');
    expect(known).toEqual([{ ...ref, path }]);
    native.resolveFileReference.mockImplementation(async (paths: string[]) => {
      const index = paths.indexOf(path);
      return index < 0 ? null : { path, candidate_index: index, is_dir: false };
    });

    const resolved = await useFileStore.getState().resolveFileReference(ref, root, [...known, ref], 'chat');
    expect(resolved).toMatchObject({ path, line: 12 });
    expect(native.searchFileTree).not.toHaveBeenCalled();
    expect(native.readFileTree).not.toHaveBeenCalled();
    // Merely rendering the chip must not read files or expose tool input as prose.
    native.resolveFileReference.mockClear();
    const html = renderToStaticMarkup(<MarkdownRenderer content={messages[2].content}
      basePath={root} contextMessageId="reply" />);
    expect(html).not.toContain('contextMessageId');
    expect(native.resolveFileReference).not.toHaveBeenCalled();
  });

  it('prefers current-turn file identity and excludes future, ambiguous and absolute references', () => {
    const tool = (id: string, path: string): ChatMessage => ({ id, role: 'assistant',
      type: 'tool_use', content: '', timestamp: 1, toolName: 'Edit', toolInput: { file_path: path } });
    const reply: ChatMessage = { id: 'reply', role: 'assistant', type: 'text', content: '', timestamp: 3 };
    const user: ChatMessage = { id: 'user', role: 'user', type: 'text', content: '', timestamp: 2 };
    const first = `${root}/A/Methodology/manual.md`;
    const second = `${root}/B/Methodology/manual.md`;
    const ref = parseFileReference('Methodology/manual.md', { basePath: root })!;
    expect(conversationFileReferenceCandidates(ref, [tool('old', first), user, tool('new', second), reply], 'reply'))
      .toEqual([{ ...ref, path: second }]);
    expect(conversationFileReferenceCandidates(ref, [user, tool('one', first), tool('two', second), reply], 'reply'))
      .toEqual([]);
    expect(conversationFileReferenceCandidates(ref, [user, reply, tool('future', first)], 'reply')).toEqual([]);
    expect(conversationFileReferenceCandidates(ref, [tool('one', first), reply], 'wrong-message')).toEqual([]);
    const absolute = parseFileReference(`${root}/Methodology/manual.md`)!;
    expect(conversationFileReferenceCandidates(absolute, [tool('one', first), reply], 'reply')).toEqual([]);
    const traversal = parseFileReference('../Methodology/manual.md', { basePath: root })!;
    expect(conversationFileReferenceCandidates(traversal, [tool('one', first), reply], 'reply')).toEqual([]);
  });

  it('reuses earlier unique structured file paths without parsing shell commands or prose', () => {
    const path = `${root}/Project/Methodology/manual.md`;
    const ref = parseFileReference('Methodology/manual.md', { basePath: root })!;
    const messages: ChatMessage[] = [
      { id: 'read', role: 'assistant', type: 'tool_use', content: '', timestamp: 1,
        toolName: 'Read', cwd: `${root}/Project`, toolInput: { file_path: 'Methodology/manual.md' } },
      { id: 'user', role: 'user', type: 'text', content: '', timestamp: 2 },
      { id: 'reply', role: 'assistant', type: 'text', content: path, timestamp: 3 },
    ];
    expect(conversationFileReferenceCandidates(ref, messages, 'reply')).toEqual([{ ...ref, path }]);
    messages[0] = { ...messages[0], toolName: 'Bash', toolInput: { command: `cat '${path}'` } };
    expect(conversationFileReferenceCandidates(ref, messages, 'reply')).toEqual([]);
  });
});
