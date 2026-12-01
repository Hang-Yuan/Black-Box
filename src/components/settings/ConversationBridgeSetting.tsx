import { useEffect, useState } from 'react';
import { bridge } from '../../lib/tauri-bridge';
import { useSettingsStore } from '../../stores/settingsStore';

export function ConversationBridgeSetting() {
  const zh = useSettingsStore((s) => s.locale === 'zh');
  const [status, setStatus] = useState<Awaited<ReturnType<typeof bridge.desktopBridgeStatus>>>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let disposed = false;
    const refresh = () => { void bridge.desktopBridgeStatus().then((value) => {
      if (!disposed) setStatus(value);
    }).catch((e) => { if (!disposed) setError(String(e)); }); };
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, []);
  const change = async () => {
    setBusy(true); setError('');
    try { setStatus(await bridge.configureDesktopBridge(!status?.enabled)); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  return <section className="rounded-xl border border-border-subtle bg-bg-secondary/35 p-4 space-y-2" data-testid="conversation-bridge-setting">
    <h3 className="text-[13px] font-semibold text-text-primary">{zh ? 'Codex 双向会话通道' : 'Two-way Codex conversations'}</h3>
    <p className="text-xs text-text-secondary leading-5">{zh
      ? '连接后，两边的 Agent 都能选择对方的会话，发送任务、引导正在运行的回合，并用回执返回结果。现有会话的权限设置继续生效。'
      : 'Agents on both sides can select conversations, send tasks, steer active turns and return linked replies. Existing conversation permissions stay in effect.'}</p>
    <button type="button" disabled={busy || !status} onClick={() => void change()}
      className="rounded-lg border border-border-subtle px-3 py-1.5 text-xs hover:bg-bg-tertiary disabled:opacity-50">
      {busy ? (zh ? '连接设置中…' : 'Updating…') : status?.enabled ? (zh ? '断开通道' : 'Disconnect') : (zh ? '连接 Codex' : 'Connect Codex')}
    </button>
    {status?.enabled && <p className="text-xs text-text-secondary" role="status">{
      status.connection?.state === 'connected'
        ? (status.connection.automaticReconnect
          ? (zh ? '即时引导已连接，正常重启后会自动恢复。' : 'Live steering is connected and will reconnect on normal launches.')
          : (zh ? '即时引导已连接，正在恢复下次启动的自动连接。' : 'Live steering is connected. Restoring automatic connection for the next launch.'))
        : status.connection?.state === 'restartRequired'
          ? (zh ? '自动连接已配置。当前 Codex 仍使用旧连接；下次正常重启后启用即时引导，之后自动恢复。当前消息按回执保留。' : 'Automatic connection is configured. Restart Codex normally once to enable live steering; later launches reconnect automatically. Current messages remain in their receipt ledger.')
          : status.connection?.state === 'ready'
            ? (zh ? '自动连接已就绪。打开 Codex 后会自动连接。' : 'Automatic connection is ready. Opening Codex reconnects automatically.')
            : status.connection?.state === 'repairing'
              ? (zh ? '正在恢复自动连接。消息和原回执会保留。' : 'Restoring the automatic connection. Messages and their original receipts are retained.')
              : status.connection?.state === 'needsAttention'
                ? (zh ? '自动引导暂不可用，请检查下面的连接原因。消息仍保留。' : 'Live steering is unavailable. Check the connection detail below; messages are retained.')
                : (zh ? '当前使用持久队列：目标会话空闲后接收消息。即时引导尚未连接。' : 'Using the persistent queue: messages are received when the target is idle. Live steering is not connected.')
    }</p>}
    <p className="text-xs text-text-tertiary">{zh ? '默认发送会引导当前回合；明确选择排队的消息会等到目标空闲。审批和压缩期间暂缓投递。' : 'Default delivery steers the current turn. Explicitly queued messages wait until the target is idle. Delivery pauses during approvals and compaction.'}</p>
    {status?.connection?.detail && <p role="alert" className="text-xs text-red-500 break-words">{status.connection.detail}</p>}
    {error && <p role="alert" className="text-xs text-red-500 break-words">{error}</p>}
  </section>;
}
