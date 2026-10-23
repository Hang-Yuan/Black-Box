import { useEffect, useState } from 'react';
import { bridge } from '../../lib/tauri-bridge';
import { useSettingsStore } from '../../stores/settingsStore';

export function ConversationBridgeSetting() {
  const zh = useSettingsStore((s) => s.locale === 'zh');
  const [status, setStatus] = useState<Awaited<ReturnType<typeof bridge.desktopBridgeStatus>>>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { void bridge.desktopBridgeStatus().then(setStatus).catch((e) => setError(String(e))); }, []);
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
    {status?.enabled && <p className="text-xs text-text-secondary">{status.running && status.codexAvailable
      ? (zh ? '本机通道已连接。Codex 当前对话需要重新连接 MCP 后才能看到新增工具。' : 'Local channel connected. Reconnect MCP in the current Codex conversation to load the new tools.')
      : (zh ? '等待 Codex 桌面连接。未投递消息会保留在回执中。' : 'Waiting for Codex desktop. Undelivered messages remain in the receipt ledger.')}</p>}
    <p className="text-xs text-text-tertiary">{zh ? '未加载的 Codex 历史会话需先打开一次；等待审批或压缩时暂缓投递。' : 'Open an unloaded Codex conversation once to receive messages. Delivery waits during approvals or compaction.'}</p>
    {error && <p role="alert" className="text-xs text-red-500 break-words">{error}</p>}
  </section>;
}
