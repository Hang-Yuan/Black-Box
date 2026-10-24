import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import { useFileStore } from '../../stores/fileStore';
import type { ParsedFileReference } from '../../stores/fileReveal';
import { useSessionStore } from '../../stores/sessionStore';
import { useChatStore } from '../../stores/chatStore';
import { conversationFileReferenceCandidates } from '../../lib/file-reference-context';
import { useSettingsStore } from '../../stores/settingsStore';
import { bridge } from '../../lib/tauri-bridge';
import { useT } from '../../lib/i18n';
import { showToast } from './Toast';

type FileAction = 'preview' | 'external' | 'reveal' | 'copy';
interface Props extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'onContextMenu'> {
  reference: ParsedFileReference;
  candidates?: ParsedFileReference[];
  rootHint?: string;
  contextMessageId?: string;
  onOpen?: (resolved: ParsedFileReference) => void | Promise<void>;
}

/** Shared by local Markdown citations and attachment cards. No reads on mount. */
export function FileReferenceButton({ reference, candidates, rootHint, contextMessageId, onOpen, children, ...props }: Props) {
  const t = useT();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const close = () => { setPosition(null); trigger.current?.focus(); };

  useLayoutEffect(() => {
    if (!position || !menu.current) return;
    const rect = menu.current.getBoundingClientRect();
    menu.current.style.left = `${Math.max(8, Math.min(position.x, window.innerWidth - rect.width - 8))}px`;
    menu.current.style.top = `${Math.max(8, Math.min(position.y, window.innerHeight - rect.height - 8))}px`;
    menu.current.querySelector<HTMLButtonElement>('button')?.focus();
  }, [position]);
  useEffect(() => {
    if (!position) return;
    const outside = (event: MouseEvent) => {
      if (!menu.current?.contains(event.target as Node)) setPosition(null);
    };
    const dismiss = () => setPosition(null);
    document.addEventListener('mousedown', outside);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('mousedown', outside);
      window.removeEventListener('resize', dismiss);
    };
  }, [position]);

  const run = async (action: FileAction) => {
    close();
    setBusy(true);
    try {
      const root = rootHint || useSettingsStore.getState().workingDirectory || useFileStore.getState().rootPath;
      const tabId = useSessionStore.getState().selectedSessionId || undefined;
      const messages = tabId ? useChatStore.getState().getTab(tabId)?.messages || [] : [];
      const knownCandidates = conversationFileReferenceCandidates(reference, messages, contextMessageId);
      const clickCandidates = [...knownCandidates, ...(candidates?.length ? candidates : [reference])];
      const resolve = async () => {
        const target = await useFileStore.getState().resolveFileReference(reference, root, clickCandidates,
          tabId);
        if (!target) throw new Error(t('files.referenceNotFound').replace('{path}', reference.displayPath));
        return target;
      };
      // WebKit requires clipboard.write during the click gesture. Resolve the
      // native path inside the item's promise instead of awaiting IPC first.
      if (action === 'copy' && typeof ClipboardItem !== 'undefined' && navigator.clipboard.write) {
        await navigator.clipboard.write([new ClipboardItem({
          'text/plain': resolve().then((target) => new Blob([target.path], { type: 'text/plain' })),
        })]);
        return;
      }
      const target = await resolve();
      if (action === 'external') await bridge.openWithDefaultApp(target.path);
      else if (action === 'reveal') await bridge.revealInFinder(target.path);
      else if (action === 'copy') await navigator.clipboard.writeText(target.path);
      else if (onOpen) await onOpen(target);
      else {
        window.dispatchEvent(new Event('blackbox:chat-layout-will-change'));
        useSettingsStore.getState().setSecondaryTab('files');
        if (!await useFileStore.getState().openFileReference(target, root, tabId)) {
          throw new Error(t('files.referenceNotFound').replace('{path}', target.path));
        }
        requestAnimationFrame(() => requestAnimationFrame(() =>
          window.dispatchEvent(new Event('blackbox:chat-layout-did-change'))));
      }
    } catch (error) {
      showToast(String(error instanceof Error ? error.message : error), 'error');
    } finally { setBusy(false); }
  };

  const items: Array<[FileAction, string]> = [
    ['preview', t('files.preview')], ['external', t('files.openDefault')],
    ['reveal', t('files.revealInFinder')], ['copy', t('files.copyPath')],
  ];
  return <>
    <button {...props} ref={trigger} type="button" title={props.title || candidates?.[0]?.path || reference.path}
      aria-haspopup="menu" aria-expanded={!!position} aria-busy={busy || undefined}
      onClick={(event) => { event.stopPropagation(); if (!busy) void run('preview'); }}
      onContextMenu={(event) => {
        event.preventDefault(); event.stopPropagation();
        setPosition({ x: event.clientX, y: event.clientY });
      }}
      onKeyDown={(event) => {
        props.onKeyDown?.(event);
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect();
          setPosition({ x: rect.left, y: rect.bottom });
        }
      }}>{children}</button>
    {position && createPortal(<div ref={menu} role="menu" aria-label={t('files.actions')}
      className="fixed z-[10000] min-w-[210px] max-w-[calc(100vw-16px)] py-1 rounded-lg border border-border-subtle bg-bg-card shadow-xl text-text-primary"
      style={{ left: position.x, top: position.y }}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); close(); }
        const buttons = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button') || []);
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault(); buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
        }
      }}>
      <div className="px-3 py-2 text-[11px] text-text-muted truncate max-w-[320px] border-b border-border-subtle">
        {reference.displayPath.split(/[/\\]/).pop()}
      </div>
      {items.map(([action, label]) => <button key={action} type="button" role="menuitem"
        onClick={() => { if (!busy) void run(action); }} disabled={busy}
        className="w-full px-3 py-2 text-[13px] text-left hover:bg-bg-secondary focus:bg-bg-secondary focus:outline-none disabled:opacity-50">
        {label}
      </button>)}
    </div>, document.body)}
  </>;
}
