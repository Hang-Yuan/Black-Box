/** Metadata only. Summary contents and private reasoning never enter this state. */
export interface CompactionState {
  phase: 'compacting' | 'resuming' | 'finished' | 'failed';
  startedAt: number;
  lastSignalAt: number;
  lastOutputAt?: number;
  outputChars?: number;
  finishedAt?: number;
  outcome?: 'success' | 'failed' | 'unknown';
  executionId?: string;
  boundaryId?: string;
}

export function isCompactionActive(state: CompactionState | undefined): boolean {
  return state?.phase === 'compacting' || state?.phase === 'resuming';
}

/** CLI 2.1.330 reports a failed local /compact as a successful SDK result.
 * Require the native command identity, so quoted error text in an answer does
 * not become a failure. Preserve the original output and ownership metadata. */
export function nativeCompactFailure(event: any): string | undefined {
  return event?.type === 'result' && event.local_command === 'compact'
    && typeof event.result === 'string' && /^Error during compaction:/i.test(event.result.trim())
    ? event.result : undefined;
}

export function normalizeCompactResult(event: any) {
  const failure = nativeCompactFailure(event);
  return failure ? { ...event, is_error: true, subtype: 'error_during_compaction', compact_error: failure } : event;
}

export function isCompactionEvent(event: any): boolean {
  return Boolean(nativeCompactFailure(event)) || event.type === 'system' && (
    event.subtype === 'compact_boundary'
    || (event.subtype === 'status' && (
      event.status === 'compacting' || event.compact_result === 'success' || event.compact_result === 'failed'
    ))
  );
}

/** A 30-second native heartbeat proves liveness, not summary progress. */
export function projectCompactionEvent(current: CompactionState | undefined, event: any, now: number) {
  if (event.parent_tool_use_id) return { state: current, progress: false, failed: false };
  const isStatus = event.type === 'system' && event.subtype === 'status';
  if (isStatus && event.status === 'compacting') {
    const continuing = current?.phase === 'compacting' && (
      !event.__executionId || !current.executionId || event.__executionId === current.executionId
    );
    const state: CompactionState = continuing ? { ...current, lastSignalAt: now } : {
      phase: 'compacting', startedAt: now, lastSignalAt: now, executionId: event.__executionId,
    };
    const chars = event.compact_output_chars;
    const validChars = Number.isSafeInteger(chars) && chars >= 0;
    const grew = validChars && chars > (state.outputChars ?? 0);
    if (validChars) state.outputChars = Math.max(state.outputChars ?? 0, chars);
    if (grew) state.lastOutputAt = now;
    return { state, progress: !continuing || grew, failed: false };
  }
  const boundary = event.type === 'system' && event.subtype === 'compact_boundary';
  const result = nativeCompactFailure(event) ? 'failed' : isStatus ? event.compact_result : undefined;
  if (boundary || result === 'success' || result === 'failed') {
    const outcome = result === 'failed' ? 'failed' : 'success';
    // Old CLIs can emit only boundaries; a later boundary is a new cycle even
    // when several compactions belong to the same execution.
    const newBoundary = boundary && event.uuid && current?.boundaryId && event.uuid !== current.boundaryId;
    const previous = newBoundary ? undefined : current;
    const duplicate = previous?.outcome === outcome && previous.finishedAt !== undefined;
    const duration = event.compact_metadata?.duration_ms ?? event.compactMetadata?.durationMs;
    const state: CompactionState = {
      ...(previous ?? { startedAt: boundary && Number.isFinite(duration) && duration >= 0 ? now - duration : now,
        executionId: event.__executionId }),
      phase: outcome === 'failed' ? 'failed' : 'resuming', outcome,
      finishedAt: previous?.finishedAt ?? now, lastSignalAt: now,
      ...(boundary && event.uuid ? { boundaryId: event.uuid } : {}),
    };
    // A boundary and a success status can arrive in either order, including
    // after the resumed response. Neither may reopen a finished phase.
    if (duplicate && previous?.phase === 'finished') state.phase = 'finished';
    return { state, progress: !duplicate, failed: outcome === 'failed' && !duplicate };
  }
  if (!isCompactionActive(current)) return { state: current, progress: false, failed: false };
  if (isStatus && event.status === 'requesting') {
    return { state: { ...current!, phase: 'resuming' as const }, progress: false, failed: false };
  }
  const kind = event.type === 'stream_event' ? event.event?.type : event.type;
  if (['assistant', 'message_start', 'result', 'process_exit'].includes(kind)) {
    return { state: { ...current!, phase: 'finished' as const, finishedAt: current!.finishedAt ?? now,
      outcome: current!.outcome ?? 'unknown' as const }, progress: false, failed: false };
  }
  return { state: current, progress: false, failed: false };
}
