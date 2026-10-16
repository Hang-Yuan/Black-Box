import { useEffect, useState } from 'react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { bridge, type ComputerAccess } from '../../lib/tauri-bridge';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useConversationToolsStore } from '../../stores/conversationToolsStore';
import { announceHeaderPopover, subscribeHeaderPopover } from '../../lib/header-popover';

const OFF: ComputerAccess = { browser: false, desktop: false };

export function ConversationTools() {
  const zh = useSettingsStore((s) => s.locale === 'zh');
  const id = useSessionStore((s) => s.selectedSessionId);
  const sessions = useSessionStore((s) => s.sessions);
  const names = useSessionStore((s) => s.customPreviews);
  const messages = useConversationToolsStore((s) => s.messages);
  const storeError = useConversationToolsStore((s) => s.error);
  const refresh = useConversationToolsStore((s) => s.refresh);
  const [panel, setPanel] = useState<'messages' | 'computer' | null>(null);
  const [target, setTarget] = useState('');
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [access, setAccess] = useState(OFF);
  const [connection, setConnection] = useState('');
  const durable = Boolean(id && /^[0-9a-f-]{36}$/i.test(id));
  const pending = messages.filter((m) => m.status === 'awaiting_approval').length;
  const label = (sessionId: string) => names[sessionId]
    || sessions.find((s) => s.id === sessionId)?.preview || sessionId;
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await action(); await refresh(); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  useEffect(() => subscribeHeaderPopover('conversation-tools', () => setPanel(null)), []);
  useEffect(() => { setPanel(null); setTarget(''); setText(''); }, [id]);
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
  const statuses: Record<string, string> = zh ? {
    awaiting_approval: '待授权', queued: '排队中', dispatching: '投递中',
    delivered: '已投递', failed: '未投递', uncertain: '结果待核实', cancelled: '已拒绝',
  } : {
    awaiting_approval: 'Approval needed', queued: 'Queued', dispatching: 'Delivering',
    delivered: 'Delivered', failed: 'Not delivered', uncertain: 'Check outcome', cancelled: 'Rejected',
  };
  const button = 'rounded-md px-2 py-1 text-xs hover:bg-bg-tertiary disabled:opacity-40';
  return (
    <div className="relative flex items-center gap-1">
      <button data-testid="conversation-messages-toggle" aria-expanded={panel === 'messages'}
        className={button + ' text-text-secondary'} onClick={() => toggle('messages')}
        title={zh ? '会话互发消息' : 'Conversation messages'}>
        <span aria-hidden>↗</span>{pending > 0 && <span className="ml-1 text-amber-500">{pending}</span>}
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
              ? '消息会排队送入目标会话，保留来源。已投递表示输入已交给对方；任务是否完成需查看回复。'
              : 'Messages keep their source and wait until the target is idle. Delivered means its input was accepted, not that the work finished.'}</p>
            {!durable && <p>{zh ? '先开始当前对话，再向其他会话发送。' : 'Start this conversation before sending.'}</p>}
            <select aria-label={zh ? '目标会话' : 'Target conversation'} value={target}
              onChange={(e) => setTarget(e.target.value)} className="w-full rounded border border-border-subtle bg-bg-secondary p-2">
              <option value="">{zh ? '选择目标会话' : 'Choose a conversation'}</option>
              {sessions.filter((s) => s.id !== id && s.path).map((s) =>
                <option key={s.id} value={s.id}>{label(s.id)}</option>)}
            </select>
            <textarea aria-label={zh ? '消息内容' : 'Message'} value={text} maxLength={16000}
              onChange={(e) => setText(e.target.value)} rows={3}
              className="w-full resize-y rounded border border-border-subtle bg-bg-secondary p-2" />
            <button className={button + ' bg-accent/10 text-accent'} disabled={!durable || !target || !text.trim() || busy}
              onClick={() => void run(async () => {
                await bridge.sendConversationMessage(id!, target, text, crypto.randomUUID());
                setText('');
              })}>{zh ? '发送' : 'Send'}</button>
            {messages.map((message) => <article key={message.id} className="rounded border border-border-subtle p-3 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <span className="min-w-0 break-words">{label(message.sourceId)} → {label(message.targetId)}</span>
                <span className="shrink-0 text-text-tertiary">{statuses[message.status]}</span>
              </div>
              <p className="whitespace-pre-wrap break-words max-h-32 overflow-y-auto">{message.text}</p>
              {message.detail && <p className="text-amber-500 break-words">{message.detail}</p>}
              {message.status === 'awaiting_approval' && <div className="flex flex-wrap gap-1">
                <button disabled={busy} className={button + ' text-accent'}
                  onClick={() => void run(() => bridge.reviewConversationMessage(message.id, true))}>{zh ? '允许本次' : 'Allow once'}</button>
                <button disabled={busy} className={button}
                  title={zh ? '允许来源会话继续发消息并读取目标近期正文' : 'Allow this source to send and read recent target messages'}
                  onClick={() => void run(() => bridge.reviewConversationMessage(message.id, true, true))}>
                  {zh ? '允许此方向的消息与读取' : 'Allow this link: send and read'}</button>
                <button disabled={busy} className={button}
                  onClick={() => void run(() => bridge.reviewConversationMessage(message.id, false))}>{zh ? '拒绝' : 'Reject'}</button>
              </div>}
              {message.status === 'delivered' && <button disabled={busy} className={button + ' text-text-tertiary'}
                onClick={() => void run(() => bridge.revokeConversationMessagePermission(message.sourceId, message.targetId))}>
                {zh ? '撤销此方向的持续授权' : 'Revoke this link'}</button>}
              <button className={button + ' text-accent'} onClick={() => {
                useSessionStore.getState().setSelectedSession(message.targetId); setPanel(null);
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
