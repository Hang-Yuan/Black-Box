import { useEffect, useRef, useState } from 'react';
import { bridge, type AutomationDefinition, type AutomationPresentation, type AutomationPresentationSuggestion } from '../../lib/tauri-bridge';
import { automationPresentation, automationWorkspaceKey } from '../../lib/automation-form';
import { useGroupStore } from '../../stores/groupStore';
import { initGroupPersistence } from '../../stores/groupPersistence';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useProviderStore } from '../../stores/providerStore';

export function AutomationPresentationFields({ definition: d, onChange }: {
  definition: AutomationDefinition; onChange: (value: AutomationDefinition) => void;
}) {
  const zh = useSettingsStore((s) => s.locale) === 'zh';
  const txt = (cn: string, en: string) => zh ? cn : en;
  const p = automationPresentation(d);
  const groups = useGroupStore((s) => s.groups);
  const sessions = useSessionStore((s) => s.sessions);
  const names = useSessionStore((s) => s.customPreviews);
  const ws = automationWorkspaceKey(d.target?.projectId || d.cwds[0] || '');
  const availableGroups = groups.filter((g) => g.workspace === ws);
  const [generating, setGenerating] = useState(false);
  const [suggestion, setSuggestion] = useState<AutomationPresentationSuggestion | null>(null);
  const [error, setError] = useState('');
  const [groupName, setGroupName] = useState('');
  const revision = useRef(0);
  const latest = useRef(d);
  latest.current = d;
  useEffect(() => { revision.current += 1; setSuggestion(null); }, [d.id, d.prompt, ws, p.name_mode, p.title_mode, p.title_template, p.group_mode, p.group_id, p.allow_group_creation, p.conversation_mode]);
  useEffect(() => { void initGroupPersistence().catch((e) => setError(String(e))); }, []);
  const update = (patch: Partial<AutomationPresentation>) => onChange({ ...d, presentation: { ...p, ...patch } });
  const inputClass = 'w-full rounded-md border border-border-subtle bg-bg-card px-3 py-2 text-[12px] text-text-primary disabled:opacity-60';
  const generate = async () => {
    setGenerating(true); setError('');
    const before = revision.current;
    try {
      await useProviderStore.getState().flushSave();
      const result = await bridge.suggestAutomationPresentation({ ...d, presentation: { ...p, language: zh ? 'zh' : 'en' } });
      if (before !== revision.current) return;
      setSuggestion(result);
      if (p.name_mode === 'auto') onChange({ ...latest.current, name: result.name });
    } catch (reason) { setError(String(reason)); }
    finally { setGenerating(false); }
  };
  return <div className="space-y-4" data-testid="automation-presentation">
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <label className="space-y-1">
        <span className="text-[11px] text-text-muted">{txt('排程名称', 'Schedule name')}</span>
        <select aria-label={txt('排程命名方式', 'Schedule naming')} className={inputClass} value={p.name_mode}
          onChange={(e) => update({ name_mode: e.target.value as 'auto' | 'fixed' })}>
          <option value="auto">{txt('模型自动命名', 'Name automatically')}</option>
          <option value="fixed">{txt('手动固定名称', 'Fixed name')}</option>
        </select>
        <input aria-label={txt('排程名称', 'Schedule name')} className={inputClass} value={d.name}
          placeholder={txt('根据任务内容自动生成', 'Generated from the task instructions')}
          disabled={p.name_mode === 'auto'} maxLength={160}
          onChange={(e) => onChange({ ...d, name: e.target.value })} />
      </label>
      <label className="space-y-1">
        <span className="text-[11px] text-text-muted">{txt('对话方式', 'Conversation')}</span>
        <select aria-label={txt('对话方式', 'Conversation')} className={inputClass} value={p.conversation_mode}
          onChange={(e) => onChange({ ...d, kind: 'cron',
            target: d.target || (d.cwds[0] ? { type: 'project', projectId: d.cwds[0] } : null),
            target_thread_id: null,
            execution_environment: e.target.value === 'reuse' ? 'local' : d.execution_environment,
            presentation: { ...p, conversation_mode: e.target.value as 'new' | 'reuse' } })}>
          <option value="new">{txt('每次新建对话', 'New conversation each run')}</option>
          <option value="reuse">{txt('持续使用同一对话', 'Continue the same conversation')}</option>
        </select>
        {p.conversation_mode === 'reuse' && <select aria-label={txt('固定对话', 'Persistent conversation')} className={inputClass}
          value={d.target_thread_id || ''} onChange={(e) => {
            const selected = sessions.find((s) => s.cliResumeId === e.target.value);
            const projectId = selected?.projectDir || selected?.project || d.target?.projectId || d.cwds[0] || '';
            onChange({ ...d, kind: 'cron', target_thread_id: e.target.value || null,
              target: { type: 'project', projectId }, cwds: projectId ? [projectId] : [], execution_environment: 'local', presentation: p });
          }}>
          <option value="">{txt('首次自动创建，以后持续使用', 'Create on first run, then keep using it')}</option>
          {d.target_thread_id && !sessions.some((s) => s.cliResumeId === d.target_thread_id) && <option value={d.target_thread_id}>{txt('已保存的对话', 'Saved conversation')}</option>}
          {sessions.filter((s) => s.cliResumeId).map((s) => <option key={s.id} value={s.cliResumeId!}>{names[s.id] || s.preview || s.id}</option>)}
        </select>}
        {p.conversation_mode === 'reuse' && <span className="block text-[10px] text-text-tertiary">{txt('每天保留独立执行记录；会话忙时等待。', 'Each run keeps its own result; busy conversations wait.')}</span>}
      </label>
      <label className="space-y-1">
        <span className="text-[11px] text-text-muted">{txt('产出对话名称', 'Conversation title')}</span>
        <select aria-label={txt('会话命名方式', 'Conversation naming')} className={inputClass} value={p.title_mode}
          onChange={(e) => update({ title_mode: e.target.value as 'auto' | 'fixed' })}>
          <option value="auto">{txt('模型自动命名', 'Name automatically')}</option>
          <option value="fixed">{txt('固定名称或格式', 'Fixed title or template')}</option>
        </select>
        {p.title_mode === 'fixed' && <><input aria-label={txt('会话名称格式', 'Conversation title template')} className={inputClass}
          maxLength={160} value={p.title_template} onChange={(e) => update({ title_template: e.target.value })} />
          <span className="block text-[10px] text-text-tertiary">{txt('可用 {name} 名称、{date} 日期、{time} 时间；也可以直接填写固定名称。', 'Use {name}, {date}, {time}, or enter a fixed title.')}</span></>}
      </label>
      <div className="space-y-1">
        <label className="space-y-1 block"><span className="text-[11px] text-text-muted">{txt('产出任务组', 'Task group')}</span>
          <select aria-label={txt('任务组选择方式', 'Group selection')} className={inputClass} value={p.group_mode}
            onChange={(e) => update({ group_mode: e.target.value as AutomationPresentation['group_mode'] })}>
            <option value="auto">{txt('模型自动选择', 'Choose automatically')}</option>
            <option value="fixed">{txt('指定任务组', 'Choose a group')}</option>
            <option value="none">{txt('不指定任务组', 'Ungrouped')}</option>
          </select>
        </label>
        {p.group_mode === 'auto' && <label className="flex gap-2 items-center py-1 text-[11px] text-text-muted">
          <input type="checkbox" checked={p.allow_group_creation} onChange={(e) => update({ allow_group_creation: e.target.checked })} />
          {txt('没有合适的组时，允许模型新建', 'Allow a new group when none fits')}
        </label>}
        {p.group_mode === 'fixed' && <>
          <select aria-label={txt('指定任务组', 'Choose a group')} className={inputClass} value={p.group_id || ''} onChange={(e) => update({ group_id: e.target.value || null })}>
            <option value="">{txt('选择当前项目中的任务组', 'Select a group in this project')}</option>
            {p.group_id && !availableGroups.some((g) => g.id === p.group_id) && <option value={p.group_id}>{txt('原任务组不可用，请重新选择', 'Previous group unavailable; choose another')}</option>}
            {availableGroups.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
          </select>
          <div className="flex gap-2"><input aria-label={txt('新任务组名称', 'New group name')} className={inputClass} value={groupName} maxLength={60}
            placeholder={txt('新任务组名称', 'New group name')} onChange={(e) => setGroupName(e.target.value)} />
            <button type="button" className="whitespace-nowrap text-[11px] text-accent disabled:opacity-40" disabled={!groupName.trim() || !ws} onClick={() => {
              const existing = availableGroups.find((g) => g.label.trim() === groupName.trim());
              const id = existing?.id || useGroupStore.getState().createGroup(ws, groupName.trim());
              update({ group_id: id }); setGroupName('');
            }}>{txt('新建', 'Create')}</button>
          </div>
        </>}
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className="rounded-md border border-border-subtle px-3 py-1.5 text-[11px] text-accent disabled:opacity-40" disabled={generating || !d.prompt.trim()} onClick={() => void generate()}>
        {generating ? txt('正在生成…', 'Generating…') : txt('预览自动命名与归组', 'Preview automatic organization')}
      </button>
      <span className="text-[10px] text-text-tertiary">{txt('手动固定的选项不受模型修改；侧栏手动改名、移组会优先保留。', 'Fixed choices and manual sidebar edits take priority.')}</span>
    </div>
    {suggestion && <div className="rounded-md bg-bg-card p-3 text-[11px] leading-5 text-text-muted" aria-live="polite">
      <div>{txt('对话名称：', 'Conversation: ')}{suggestion.title}</div>
      <div>{txt('任务组：', 'Group: ')}{groups.find((g) => g.id === suggestion.group_id)?.label || suggestion.new_group_label || txt('未分类', 'Ungrouped')}
        {suggestion.new_group_label && txt('（首次运行时创建）', ' (created on first run)')}</div>
      {suggestion.warning && <div className="text-warning">{txt('自动生成暂不可用，将使用可读名称继续执行。', 'Automatic organization is unavailable; a readable fallback will be used.')}</div>}
    </div>}
    {error && <div role="alert" className="text-[11px] text-error">{error}</div>}
  </div>;
}
