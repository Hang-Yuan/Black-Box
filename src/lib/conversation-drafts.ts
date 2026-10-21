import { bridge } from './tauri-bridge';

export const isConversationUuid = (id: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

// Serialize a draft's register/update/discard operations, including a quick
// create-then-delete. Legacy temporary fork IDs are adopted by the CLI later.
const writes = new Map<string, Promise<void>>();
function write(id: string, action: () => Promise<void>): Promise<void> {
  if (!isConversationUuid(id)) return Promise.resolve();
  const next = (writes.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
  writes.set(id, next);
  void next.finally(() => { if (writes.get(id) === next) writes.delete(id); }).catch(() => {});
  return next;
}
export function persistConversationDraft(id: string, project: string): Promise<void> {
  if (!project) return Promise.resolve();
  return write(id, () => bridge.registerConversationDraft(id, project));
}
export function discardConversationDraft(id: string): Promise<void> {
  return write(id, () => bridge.discardConversationDraft(id));
}
