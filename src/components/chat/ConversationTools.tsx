import { useEffect, useState, useRef } from 'react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { bridge, type ComputerAccess } from '../../lib/tauri-bridge';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useConversationToolsStore } from '../../stores/conversationToolsStore';
import { announceHeaderPopover, subscribeHeaderPopover } from '../../lib/header-popover';
import { conversationMessageStatus } from '../../lib/conversation-message-status';

const OFF: ComputerAccess = { browser: false, desktop: false };

export function ConversationTools() {
  const zh = useSettingsStore((s) => s.locale === 'zh');
  const id = useSessionStore((s) => s.selectedSessionId);
  const sessions = useSessionStore((s) => s.sessions);
  const names = useSessionStore((s) => s.customPreviews);
  const messages = useConversationToolsStore((s) => s.messages);
  const codexConversations = useConversationToolsStore((s) => s.codexConversations);
  const storeError = useConversationToolsStore((s) => s.error);
  const refresh = useConversationToolsStore((s) => s.refresh);
  const [panel, setPanel] = useState<'messages' | 'computer' | null>(null);
  const [target, setTarget] = useState('');
  const requestKey = useRef<{ fingerprint: string; key: string } | null>(null);
  const [text, setText] = useState('');
  const [title, setTitle] = useState('');
  const [deliveryMode, setDeliveryMode] = useState<'steer' | 'queue'>('steer');
  const [archived, setArchived] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [access, setAccess] = useState(OFF);
  const [connection, setConnection] = useState('');
  const durable = Boolean(id && /^[0-9a-f-]{36}$/i.test(id));
  const pending = messages.filter((m) => m.status === 'preparing' || m.status === 'queued' || m.status === 'dispatching').length;
  const label = (sessionId: string) => names[sessionId]
    || codexConversations.find((s) => s.id === sessionId)?.title
    || sessions.find((s) => s.id === sessionId)?.preview || sessionId;
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await action(); await refresh(); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  useEffect(() => subscribeHeaderPopover('conversation-tools', () => setPanel(null)), []);
  useEffect(() => { setPanel(null); setTarget(''); setText(''); setTitle(''); setDeliveryMode('steer'); }, [id]);
  useEffect(() => {
    if (panel !== 'messages') return;
    void useConversationToolsStore.getState().refreshCodexConversations().catch((e) => setError(String(e)));
    let stale = false;
    void bridge.loadArchivedSessions().then((value) => { if (!stale) setArchived(value); })
      .catch((e) => { if (!stale) setError(String(e)); });
    return () => { stale = true; };
  }, [panel]);
  useEffect(() => {
    setAccess(OFF); setError(null); setConnection('');
    let stale = false;
    const update = () => { if (id && durable) {
      bridge.getComputerAccess(id).then((value) => { if (!stale) setAccess(value); })
        .catch((e) => { if (!stale) setError(String(e)); });
    } };
    update();
    const timer = panel === 'computer' ? window.setInterval(update, 2000) : undefined;
    return () => { stale = true; window.clearInterval(timer); };
  }, [id, durable, panel]);
  const toggle = (next: 'messages' | 'computer') => {
    if (panel !== next) announceHeaderPopover('conversation-tools');
    setPanel(panel === next ? null : next);
  };
  const changeAccess = async (next: ComputerAccess) => {
    if (!id) return;
    const captured = id;
    const value = await bridge.setComputerAccess(captured, next.browser, next.desktop);
    if (useSessionStore.getState().selectedSessionId === captured) setAccess(value);
  };
  const button = 'rounded-md px-2 py-1 text-xs hover:bg-bg-tertiary disabled:opacity-40';
  return (
    <div className="relative flex items-center gap-1">
      <button data-testid="conversation-messages-toggle" aria-expanded={panel === 'messages'}
        className={button + ' text-text-secondary'} onClick={() => toggle('messages')}
        title={zh ? '会话互发消息' : 'Conversation messages'}>
        <span aria-hidden>↗</span>{pending > 0 && <span className="ml-1 text-text-secondary">{pending}</span>}
      </button>
      <button data-testid="computer-use-toggle" aria-expanded={panel === 'computer'}
        className={button + (access.browser || access.desktop ? ' text-accent' : ' text-text-secondary')}
        onClick={() => toggle('computer')} title={zh ? '电脑控制' : 'Computer use'}>
        <svg aria-hidden width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
          <rect x="1" y="2" width="14" height="10" rx="2"/><path d="M5 15h6M8 12v3"/>
        </svg>
      </button>
      {panel && <>
        <div className="fixed inset-0 z-40" onClick={() => setPanel(null)} />
        <section role="dialog" aria-label={panel === 'messages' ? (zh ? '会话消息' : 'Messages') : 'Computer use'}
          className="absolute right-0 top-full z-50 mt-2 w-[min(440px,85vw)] max-h-[70vh] overflow-y-auto
            rounded-lg border border-border-subtle bg-bg-primary p-4 shadow-xl text-text-primary text-xs space-y-3">
          <div className="flex items-center justify-between">
            <strong>{panel === 'messages' ? (zh ? '会话消息' : 'Conversation messages') : 'Computer use'}</strong>
            <button className={button} onClick={() => setPanel(null)} aria-label={zh ? '关闭' : 'Close'}>×</button>
          </div>
          {(error || storeError) && <p role="alert" className="text-red-500 break-words">{error || storeError}</p>}
          {panel === 'messages' ? <>
            <p className="text-text-tertiary leading-5">{zh
              ? '默认引导正在运行的会话，空闲或空白会话会自动启动，无需再次确认。也可以直接新建会话并布置任务。已投递表示输入已交给对方，任务进展看回复。'
              : 'By default, steer a running conversation or start an idle or empty one. You can also create a conversation with its first task. No extra confirmation. Delivered means input was accepted; check the reply for progress.'}</p>
            {!durable && <p>{zh ? '先开始当前对话，再向其他会话发送。' : 'Start this conversation before sending.'}</p>}
            <select aria-label={zh ? '目标会话' : 'Target conversation'} value={target}
              onChange={(e) => setTarget(e.target.value)} className="w-full rounded border border-border-subtle bg-bg-secondary p-2">
              <option value="">{zh ? '选择目标会话' : 'Choose a conversation'}</option>
              <option value="__new__">{zh ? '＋ 新建并启动会话' : '+ Create and start a conversation'}</option>
              {sessions.filter((s) => s.id !== id && s.project && /^[0-9a-f-]{36}$/i.test(s.id) && !archived.includes(s.id)).map((s) =>
                <option key={s.id} value={s.id}>{label(s.id) || (zh ? '新会话' : 'New conversation')}</option>)}
              {codexConversations.length > 0 && <optgroup label="Codex">
                {codexConversations.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
              </optgroup>}
            </select>
            {target === '__new__' ? <input aria-label={zh ? '会话标题' : 'Conversation title'}
              placeholder={zh ? '新会话标题' : 'New conversation title'} value={title} maxLength={200}
              onChange={(e) => setTitle(e.target.value)} className="w-full rounded border border-border-subtle bg-bg-secondary p-2" />
              : <div className="flex items-center gap-2" role="group" aria-label={zh ? '投递方式' : 'Delivery mode'}>
                {(['steer', 'queue'] as const).map((mode) => <button key={mode} type="button"
                  aria-pressed={deliveryMode === mode} onClick={() => setDeliveryMode(mode)}
                  className={button + (deliveryMode === mode ? ' bg-accent/10 text-accent' : ' text-text-tertiary')}>
                  {mode === 'steer' ? (zh ? '引导（默认）' : 'Steer (default)') : (zh ? '排队' : 'Queue')}
                </button>)}
              </div>}
            <textarea aria-label={zh ? '消息内容' : 'Message'} value={text} maxLength={16000}
              onChange={(e) => setText(e.target.value)} rows={3}
              className="w-full resize-y rounded border border-border-subtle bg-bg-secondary p-2" />
            <button className={button + ' bg-accent/10 text-accent'} disabled={!durable || !target || !text.trim() || (target === '__new__' && !title.trim()) || busy}
              onClick={() => void run(async () => {
                const fingerprint = JSON.stringify([id, target, title.trim(), text, deliveryMode]);
                if (requestKey.current?.fingerprint !== fingerprint) {
                  requestKey.current = { fingerprint, key: crypto.randomUUID() };
                }
                const key = requestKey.current.key;
                if (target === '__new__') {
                  await bridge.createConversation(id!, title.trim(), text, key);
                  await useSessionStore.getState().fetchSessions();
                  setTitle('');
                } else {
                  await bridge.sendConversationMessage(id!, target, text, key, deliveryMode);
                }
                requestKey.current = null;
                setText('');
              })}>{target === '__new__' ? (zh ? '创建并启动' : 'Create and start') : (zh ? '发送' : 'Send')}</button>
            {messages.filter((m) => m.sourceId === id || m.targetId === id).map((message) => <article key={message.id} className="rounded border border-border-subtle p-3 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <span className="min-w-0 break-words">{label(message.sourceId)} → {label(message.targetId)}</span>
                <span className="shrink-0 text-text-tertiary">{conversationMessageStatus(message, zh)}</span>
              </div>
              <p className="whitespace-pre-wrap break-words max-h-32 overflow-y-auto">{message.text}</p>
              {message.detail && <p className="text-amber-500 break-words">{message.detail}</p>}
              <button className={button + ' text-accent'} onClick={() => {
                if (message.targetId.startsWith('codex:')) {
                  void bridge.openCodexConversation(message.targetId).catch((e) => setError(String(e)));
                } else window.dispatchEvent(new CustomEvent('blackbox:open-session', {
                  detail: { sessionId: message.targetId },
                }));
                setPanel(null);
              }}>{zh ? '打开目标会话' : 'Open target'}</button>
            </article>)}
          </> : <>
            <p className="leading-5 text-text-tertiary">{zh
              ? '为当前会话授权后，Agent 按需启动工具。浏览器使用独立 Chrome 登录资料；桌面会读取屏幕并操作 macOS 应用。授权在应用退出或会话进程结束时失效。'
              : 'Grant access for this conversation. Tools start on demand. Browser uses a separate Chrome profile; desktop can read and operate macOS apps. Access ends when the app or conversation process exits.'}</p>
            {!durable && <p>{zh ? '开始对话后可启用。' : 'Start the conversation to enable access.'}</p>}
            <label className="flex items-center gap-2"><input type="checkbox" checked={access.browser}
              disabled={!durable || busy} onChange={(e) => void run(() => changeAccess({ ...access, browser: e.target.checked }))}/>
              {zh ? '允许浏览器操作' : 'Allow browser control'} · Playwright</label>
            <label className="flex items-center gap-2"><input type="checkbox" checked={access.desktop}
              disabled={!durable || busy} onChange={(e) => void run(() => changeAccess({ ...access, desktop: e.target.checked }))}/>
              {zh ? '允许 macOS 桌面操作' : 'Allow macOS desktop control'} · Peekaboo</label>
            <p className="leading-5 text-text-tertiary">{zh
              ? '需要 Node.js 22+；浏览器需要 Chrome；桌面需要 macOS 15+、屏幕录制与辅助功能权限。首次连接会下载工具，可能需要几分钟。'
              : 'Requires Node.js 22+, Chrome for browser, and macOS 15+ with Screen Recording and Accessibility for desktop. The first connection downloads tools and may take a few minutes.'}</p>
            <div className="flex flex-wrap gap-2">
              {(['browser', 'desktop'] as const).filter((provider) => access[provider]).map((provider) =>
                <button key={provider} disabled={busy} className={button} onClick={() => void run(async () => {
                  const captured = id!;
                  const count = await bridge.checkComputerConnection(captured, provider);
                  if (useSessionStore.getState().selectedSessionId === captured) {
                    setConnection(provider + ': ' + count + (zh ? ' 个工具已连接；应用操作仍需系统权限。' : ' tools connected; app operations still require OS permissions.'));
                  }
                })}>{zh ? '检查 ' + (provider === 'browser' ? '浏览器' : '桌面') : 'Check ' + provider}</button>)}
              <button className={button + ' bg-red-500/10 text-red-500'}
                onClick={() => { void bridge.stopComputerUse().then(() => {
                  setAccess(OFF); setConnection('');
                }).catch((e) => setError(String(e))); }}>
                {zh ? '停止全部电脑控制' : 'Stop all computer control'}</button>
              <button className={button} onClick={() => void openUrl('https://github.com/openclaw/Peekaboo/blob/main/docs/permissions.md')}>
                {zh ? '权限设置说明' : 'Permission setup'}</button>
            </div>
            {connection && <p role="status" className="text-text-secondary">{connection}</p>}
            <p className="text-text-tertiary">{zh
              ? '启用后可直接说：“用浏览器检查这个页面”或“用电脑操作指定应用”。'
              : 'Then ask: “Use the browser to check this page” or “Use my computer to operate this app”.'}</p>
          </>}
        </section>
      </>}
    </div>
  );
}
