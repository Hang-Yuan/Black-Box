import { bridge } from '../lib/tauri-bridge';
import { useGroupStore, type SessionGroup } from './groupStore';

let saveSubscribed = false;
let groupSaveQueue: Promise<void> = Promise.resolve();
let hydrating = false;
let revision = 0;

export async function flushGroupPersistence(): Promise<void> {
  await groupSaveQueue;
}

function hydrate(groups: SessionGroup[]) {
  hydrating = true;
  try { useGroupStore.setState({ groups }); }
  finally { hydrating = false; }
}

async function refreshGroups() {
  await groupSaveQueue;
  const before = revision;
  const data = await bridge.loadSessionGroups();
  if (before === revision && Array.isArray(data)) hydrate(data as SessionGroup[]);
}

/**
 * Hydrate the task-group projection from Black Box's unified session metadata
 * authority, then keep that authority in sync on every change. Group order,
 * member order, and in-group pins are written atomically together with the
 * tombstones that protect user removals from stale legacy imports.
 */
export async function initGroupPersistence(): Promise<void> {
  await refreshGroups();

  // Subscribe exactly once: every later store mutation writes back to disk.
  // Registered after the initial hydrate so loading doesn't trigger a save.
  if (!saveSubscribed) {
    saveSubscribed = true;
    useGroupStore.subscribe((state, previous) => {
      if (hydrating || state.groups === previous.groups) return;
      revision += 1;
      const snapshot = state.groups;
      const base = previous.groups;
      // Tauri commands may execute concurrently. Serialize complete group
      // snapshots so an older create/rename cannot land after a newer reorder.
      groupSaveQueue = groupSaveQueue
        .then(async () => {
          const merged = await bridge.saveSessionGroups(snapshot, base);
          if (useGroupStore.getState().groups === snapshot && Array.isArray(merged)) hydrate(merged as SessionGroup[]);
        })
        .catch((error) => {
          console.error('[BLACKBOX Metadata] Failed to persist session groups:', error);
        });
    });
    void bridge.onSessionGroupsChanged(() => {
      void refreshGroups().catch((error) => console.error('[BLACKBOX Metadata] Group refresh failed:', error));
    }).catch((error) => console.error('[BLACKBOX Metadata] Group listener failed:', error));
  }
}
