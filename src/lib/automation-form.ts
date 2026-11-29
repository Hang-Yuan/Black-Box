import type { AutomationDefinition, AutomationPresentation } from './tauri-bridge';

export function automationPresentation(draft: AutomationDefinition): AutomationPresentation {
  return {
    name_mode: 'fixed', title_mode: 'auto', title_template: '{name} · {date}',
    group_mode: 'none', group_id: null, allow_group_creation: true,
    conversation_mode: draft.kind === 'heartbeat' ? 'reuse' : 'new',
    ...draft.presentation,
  };
}

export function automationWorkspaceKey(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+(?=\/)/, '~')
    .replace(/^[A-Za-z]:[/\\]Users[/\\][^/\\]+(?=[/\\])/i, '~');
}

/** Build a new scheduled-task draft with project context and inherited system defaults. */
export function createAutomationDraft(
  projectDirectory: string,
  targetThreadId: string | null,
  now = Date.now(),
): AutomationDefinition {
  return {
    version: 1,
    id: '',
    kind: 'cron',
    name: '',
    presentation: { name_mode: 'auto', title_mode: 'auto', title_template: '{name} · {date}',
      group_mode: 'auto', group_id: null, allow_group_creation: true, conversation_mode: 'new' },
    prompt: '',
    status: 'ACTIVE',
    rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0',
    model: null,
    auxiliary_model: null,
    reasoning_effort: 'high',
    agent_teams_enabled: false,
    data_write_subdirectories: [],
    execution_environment: 'worktree',
    target: { type: 'project', projectId: projectDirectory },
    cwds: projectDirectory ? [projectDirectory] : [],
    target_thread_id: targetThreadId,
    completion_probe: null,
    created_at: now,
    updated_at: now,
  };
}

/**
 * Normalize a UI draft into the backend contract.
 * Heartbeats always run in the original conversation's local project context;
 * worktrees are only meaningful for independent Cron runs.
 */
export function prepareAutomationDefinitionForSave(
  draft: AutomationDefinition,
  rrule: string,
): AutomationDefinition {
  // Old definitions can still carry these unknown fields in memory. Strip
  // them without making infrastructure bindings part of the current API.
  const legacyDraft = draft as AutomationDefinition & {
    provider_id?: unknown;
    provider_revision?: unknown;
  };
  const {
    provider_id: _legacyProviderId,
    provider_revision: _legacyProviderRevision,
    ...portableDraft
  } = legacyDraft;
  const projectId = draft.target?.projectId.trim() || '';
  const presentation = automationPresentation(draft);
  const reuse = draft.kind === 'heartbeat' || presentation.conversation_mode === 'reuse';
  return {
    ...portableDraft,
    presentation,
    rrule,
    execution_environment: reuse
      ? 'local'
      : draft.execution_environment,
    target: draft.kind === 'cron' && projectId
      ? { type: 'project', projectId }
      : null,
    cwds: draft.kind === 'cron'
      ? (projectId ? [projectId] : [])
      : draft.cwds.map((path) => path.trim()).filter(Boolean),
    target_thread_id: reuse ? draft.target_thread_id : null,
  };
}

/** Basic form completeness; filesystem/Git validation remains authoritative in Rust. */
export function isAutomationDraftComplete(draft: AutomationDefinition | null): boolean {
  if (!draft) return false;
  const p = automationPresentation(draft);
  return Boolean(
    draft
    && (p.name_mode === 'auto' || draft.name.trim())
    && draft.prompt.trim()
    && (p.title_mode === 'auto' || p.title_template.trim())
    && (p.group_mode !== 'fixed' || p.group_id)
    && (draft.kind === 'cron'
      ? draft.target?.projectId.trim()
      : draft.target_thread_id?.trim()),
  );
}
