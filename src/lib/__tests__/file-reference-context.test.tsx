import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { expandSameNameReferences, fileReferenceCandidates, fileReferenceContext } from '../file-reference-context';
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
});
