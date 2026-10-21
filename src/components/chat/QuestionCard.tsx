import { useState, useCallback, useEffect, useRef } from 'react';
import { type ChatMessage, useChatStore } from '../../stores/chatStore';
import { bridge } from '../../lib/tauri-bridge';
import { useT } from '../../lib/i18n';
import { buildAskUserQuestionAnswers } from '../../lib/ask-user-question';
import { teardownSession } from '../../lib/sessionLifecycle';
import { isOpenInteraction } from '../../lib/interaction-state';

/** Decode literal Unicode escape sequences (e.g. `\u2014`) that appear in text. */
function decodeUnicodeEscapes(text: string): string {
  return text.replace(/\\u([0-9A-Fa-f]{4})/g, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

interface Props {
  message: ChatMessage;
  /** When true, card renders in floating overlay mode (no left margin). */
  floating?: boolean;
}

/**
 * QuestionCard — enhanced interactive question flow (AskUserQuestion).
 *
 * Enhancements over the inline version:
 * - Card wrapper with accent left border when active
 * - Visual progress bar (colored segments) replacing "1 / 3" text
 * - Better option styling with hover scale effect
 * - Answered questions shown with timeline connector
 */
export function QuestionCard({ message, floating }: Props) {
  const t = useT();
  const questions = message.questions || [];
  const [currentIdx, setCurrentIdx] = useState(0);
  const [selectedMap, setSelectedMap] = useState<Record<number, Set<number>>>({});
  const [otherText, setOtherText] = useState<Record<number, string>>({});
  const [useOther, setUseOther] = useState<Record<number, boolean>>({});
  const [answeredMap, setAnsweredMap] = useState<Record<number, string>>({});
  const recoveryStartedRef = useRef(false);

  const currentQ = questions[currentIdx];
  const isFullyResolved = message.resolved
    && message.interactionState !== 'expired'
    && message.interactionState !== 'failed';

  const handleToggle = useCallback((optIdx: number, multi: boolean) => {
    if (isFullyResolved) return;
    const qIdx = currentIdx;
    setSelectedMap((prev) => {
      const current = prev[qIdx] || new Set<number>();
      const next = new Set(current);
      if (multi) {
        if (next.has(optIdx)) next.delete(optIdx);
        else next.add(optIdx);
      } else {
        next.clear();
        next.add(optIdx);
      }
      setUseOther((p) => ({ ...p, [qIdx]: false }));
      return { ...prev, [qIdx]: next };
    });
  }, [isFullyResolved, currentIdx]);

  const handleOtherToggle = useCallback(() => {
    if (isFullyResolved) return;
    const qIdx = currentIdx;
    setUseOther((prev) => {
      const next = !prev[qIdx];
      if (next) {
        setSelectedMap((p) => ({ ...p, [qIdx]: new Set<number>() }));
      }
      return { ...prev, [qIdx]: next };
    });
  }, [isFullyResolved, currentIdx]);

  const getCurrentAnswer = useCallback((): string => {
    const qIdx = currentIdx;
    const q = questions[qIdx];
    if (!q) return '';
    if (useOther[qIdx] && otherText[qIdx]?.trim()) {
      return otherText[qIdx].trim();
    }
    const selected = selectedMap[qIdx] || new Set<number>();
    return Array.from(selected)
      .map((i) => q.options[i]?.label)
      .filter(Boolean)
      .join(', ');
  }, [currentIdx, questions, selectedMap, useOther, otherText]);

  const hasCurrentSelection = useOther[currentIdx]
    ? !!otherText[currentIdx]?.trim()
    : (selectedMap[currentIdx]?.size || 0) > 0;

  const interactionState = message.interactionState ?? (isFullyResolved ? 'resolved' : 'pending');
  const isSending = interactionState === 'sending';
  const isFailed = interactionState === 'failed';
  const isExpired = interactionState === 'expired' || (!isFullyResolved && !isOpenInteraction(message));
  const isClosed = isFullyResolved || isExpired;
  // Phase 4 §5.3 (S3): the card can only submit once the CLI's control_request
  // has arrived with a requestId. Until then, buttons are disabled with a
  // "loading" label. After 5s without a requestId, surface a "retry sync" hint
  // — four-reviewer consensus rejected the legacy sendStdin 5s fallback because
  // it pollutes the conversation without unblocking the CLI.
  const awaitingSdkPatch = !isFullyResolved
    && !isExpired
    && !isFailed
    && !message.permissionData?.requestId;
  const [showRetryHint, setShowRetryHint] = useState(false);
  useEffect(() => {
    if (!awaitingSdkPatch) {
      setShowRetryHint(false);
      return;
    }
    const timer = setTimeout(() => setShowRetryHint(true), 5_000);
    return () => clearTimeout(timer);
  }, [awaitingSdkPatch, message.permissionData?.requestId]);

  /** Resolve the (tabId, stdinId) this card belongs to — prefers the owner stamp
   *  set at creation time (Phase 4 §5.3), falls back to the current tab meta
   *  only for backward compat with cards created before the owner field existed. */
  const resolveOwner = useCallback((): { tabId: string; stdinId: string } | null => {
    if (message.owner?.tabId && message.owner.stdinId) return { ...message.owner };
    // Legacy fallback: search active tabs for a matching stdinId via the message
    // being present in the tab; only safe if exactly one match.
    const tabs = Array.from(useChatStore.getState().tabs.values());
    const match = tabs.find((t) => t.messages.some((m) => m.id === message.id));
    const stdinId = match?.sessionMeta.stdinId;
    if (match && stdinId) return { tabId: match.tabId, stdinId };
    return null;
  }, [message.owner, message.id]);

  const recoverStuckInteraction = useCallback(async () => {
    if (recoveryStartedRef.current || isFullyResolved || !awaitingSdkPatch) return;
    recoveryStartedRef.current = true;
    const owner = resolveOwner();
    if (!owner) {
      recoveryStartedRef.current = false;
      return;
    }
    const { setInteractionState, setActivityStatus } = useChatStore.getState();
    setInteractionState(
      owner.tabId,
      message.id,
      'expired',
      t('msg.questionSyncReleased'),
    );
    try {
      await bridge.interruptSession(owner.stdinId);
      setActivityStatus(owner.tabId, { phase: 'thinking' });
    } catch (interruptError) {
      try {
        await teardownSession(owner.stdinId, owner.tabId, 'stop');
      } catch (stopError) {
        setInteractionState(
          owner.tabId,
          message.id,
          'failed',
          `${String(interruptError)}; ${String(stopError)}`,
        );
      }
    }
  }, [isFullyResolved, awaitingSdkPatch, resolveOwner, message.id, t]);

  useEffect(() => {
    if (!awaitingSdkPatch || isFullyResolved) return;
    const timer = setTimeout(() => {
      void recoverStuckInteraction();
    }, 15_000);
    return () => clearTimeout(timer);
  }, [awaitingSdkPatch, isFullyResolved, recoverStuckInteraction]);

  const handleConfirm = useCallback(async () => {
    if (isFullyResolved || isSending || awaitingSdkPatch) return;
    const permData = message.permissionData;
    if (!permData?.requestId) return;

    const answerText = getCurrentAnswer();
    setAnsweredMap((prev) => ({ ...prev, [currentIdx]: answerText }));

    const isLast = currentIdx >= questions.length - 1;
    if (isLast) {
      const owner = resolveOwner();
      if (!owner) return;
      const { setInteractionState, setSessionStatus, setActivityStatus } = useChatStore.getState();
      const answers = buildAskUserQuestionAnswers(questions, {
        selectedMap,
        useOther,
        otherText,
      });
      setInteractionState(owner.tabId, message.id, 'sending');
      try {
        // SDK control path only — the legacy sendStdin fallback was removed
        // because that channel cannot resolve a control_request (v3 §5.3).
        const updatedInput = { ...message.toolInput, answers };
        await bridge.respondPermission(
          owner.stdinId,
          permData.requestId,
          true,
          undefined,
          permData.toolUseId,
          updatedInput,
        );
        setInteractionState(owner.tabId, message.id, 'resolved');
        setSessionStatus(owner.tabId, 'running');
        setActivityStatus(owner.tabId, { phase: 'thinking' });
      } catch (err) {
        setInteractionState(owner.tabId, message.id, 'failed', String(err));
      }
    } else {
      setCurrentIdx(currentIdx + 1);
    }
  }, [isFullyResolved, isSending, awaitingSdkPatch, currentIdx, questions, selectedMap, useOther, otherText, message.id, message.permissionData, message.toolInput, getCurrentAnswer, resolveOwner]);

  const handleSkip = useCallback(async () => {
    if (isFullyResolved || isSending || awaitingSdkPatch) return;
    const permData = message.permissionData;
    if (!permData?.requestId) return;
    const owner = resolveOwner();
    if (!owner) return;
    const { setInteractionState, setSessionStatus, setActivityStatus } = useChatStore.getState();
    setInteractionState(owner.tabId, message.id, 'sending');
    try {
      const updatedInput = { ...message.toolInput, answers: {} };
      await bridge.respondPermission(
        owner.stdinId,
        permData.requestId,
        true,
        undefined,
        permData.toolUseId,
        updatedInput,
      );
      setInteractionState(owner.tabId, message.id, 'resolved');
      setSessionStatus(owner.tabId, 'running');
      setActivityStatus(owner.tabId, { phase: 'thinking' });
    } catch (err) {
      setInteractionState(owner.tabId, message.id, 'failed', String(err));
    }
  }, [isFullyResolved, isSending, awaitingSdkPatch, message.id, message.permissionData, message.toolInput, resolveOwner]);

  if (isExpired) {
    return (
      <details data-testid="closed-question" className={`${floating ? '' : 'ml-[72px]'} rounded-lg border border-border-subtle text-xs text-text-tertiary`}>
        <summary className="cursor-pointer px-3 py-2">
          {t('msg.questionClosed')}
        </summary>
        <div className="px-3 pb-3 space-y-1 text-text-secondary">
          {questions.map((question, index) => <div key={index}>{decodeUnicodeEscapes(question.question)}</div>)}
          {message.interactionError && <p className="text-text-tertiary">{message.interactionError}</p>}
        </div>
      </details>
    );
  }

  return (
    <div className={`${floating ? '' : 'ml-[72px]'} animate-scale-in ${isFullyResolved ? 'opacity-80' : ''}`}>
      <div className={`rounded-lg border overflow-hidden transition-all duration-200
        ${isFullyResolved
          ? 'border-border-subtle bg-bg-secondary/20'
          : 'border-l-[3px] border-l-accent border-r border-t border-b border-r-accent/15 border-t-accent/15 border-b-accent/15 bg-gradient-to-r from-accent/[0.03] to-transparent'
        }`}>
        {/* Keep the question visible after reload, including unanswered history. */}
        {isClosed && Object.keys(answeredMap).length === 0 && questions.length > 0 && (
          <div className="px-3 py-2 space-y-1 text-xs text-text-secondary">
            {questions.map((question, index) => (
              <div key={index}>{decodeUnicodeEscapes(question.question)}</div>
            ))}
          </div>
        )}

        {/* Already answered questions — timeline view */}
        {Object.keys(answeredMap).length > 0 && (
          <div className="px-3 pt-2 pb-1 space-y-1">
            {Object.entries(answeredMap).map(([idxStr, answer]) => {
              const qIdx = Number(idxStr);
              const q = questions[qIdx];
              if (!q) return null;
              return (
                <div key={qIdx} className="flex items-start gap-2 py-1">
                  {/* Timeline connector dot */}
                  <div className="flex flex-col items-center flex-shrink-0 mt-0.5">
                    <div className="w-2 h-2 rounded-full bg-success" />
                    {qIdx < Object.keys(answeredMap).length - 1 && (
                      <div className="w-px h-3 bg-border-subtle mt-0.5" />
                    )}
                  </div>
                  <div className="text-xs text-text-muted min-w-0">
                    <span className="text-text-secondary">{decodeUnicodeEscapes(q.question)}</span>
                    {' \u2192 '}
                    <span className="text-text-primary font-medium">{decodeUnicodeEscapes(answer)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Resolved state — show all answers */}
        {isFullyResolved && Object.keys(answeredMap).length === 0 && (
          <div className="flex items-center gap-1.5 px-3 py-2">
            <svg width="10" height="10" viewBox="0 0 12 12" fill="none"
              stroke="currentColor" strokeWidth="1.5" className="text-success">
              <path d="M2.5 6l2.5 2.5 4.5-4.5" />
            </svg>
            <span className="text-xs text-text-muted">{t('msg.responded')}</span>
          </div>
        )}

        {/* Current question — interactive */}
        {!isClosed && currentQ && (
          <div className="px-3 py-3">
            {/* Visual progress bar for multi-question */}
            {questions.length > 1 && (
              <div className="flex items-center gap-1.5 mb-3">
                <div className="flex gap-0.5 flex-1">
                  {questions.map((_, i) => (
                    <div key={i} className={`h-1 rounded-full flex-1 transition-all duration-300
                      ${i < currentIdx
                        ? 'bg-success'
                        : i === currentIdx
                          ? 'bg-accent'
                          : 'bg-border-subtle'
                      }`} />
                  ))}
                </div>
                <span className="text-[10px] text-text-tertiary font-mono flex-shrink-0">
                  {currentIdx + 1}/{questions.length}
                </span>
              </div>
            )}

            {/* Question text with header badge */}
            <div className="flex items-start gap-2 mb-3">
              {currentQ.header && (
                <span className="flex-shrink-0 px-1.5 py-0.5 rounded
                  bg-accent/10 text-accent text-[10px] font-bold
                  uppercase tracking-wider mt-px">
                  {decodeUnicodeEscapes(currentQ.header)}
                </span>
              )}
              <span className="text-xs text-text-primary font-medium leading-relaxed">
                {decodeUnicodeEscapes(currentQ.question)}
              </span>
            </div>

            {/* Options */}
            <div className="flex flex-col gap-1.5 mb-3">
              {currentQ.options.map((opt, optIdx) => {
                const isSelected = selectedMap[currentIdx]?.has(optIdx) || false;
                return (
                  <button
                    key={optIdx}
                    onClick={() => handleToggle(optIdx, !!currentQ.multiSelect)}
                    data-testid={`ask-question-option-${currentIdx}-${optIdx}`}
                    className={`text-left px-3 py-2 rounded-md text-xs
                      transition-all duration-150 border cursor-pointer
                      hover:scale-[1.01]
                      ${isSelected
                        ? 'border-accent bg-accent/10 text-accent shadow-sm'
                        : 'border-border-subtle text-text-secondary hover:border-accent/30 hover:bg-bg-secondary/50'
                      }`}
                  >
                    <span className="font-medium">{decodeUnicodeEscapes(opt.label)}</span>
                    {opt.description && (
                      <span className="text-text-tertiary ml-1.5">{'\u2014'} {decodeUnicodeEscapes(opt.description)}</span>
                    )}
                  </button>
                );
              })}

              {/* Other option */}
              <button
                onClick={handleOtherToggle}
                data-testid={`ask-question-other-${currentIdx}`}
                className={`text-left px-3 py-2 rounded-md text-xs
                  transition-all duration-150 border cursor-pointer
                  hover:scale-[1.01]
                  ${useOther[currentIdx]
                    ? 'border-accent bg-accent/10 text-accent'
                    : 'border-border-subtle text-text-tertiary hover:border-accent/30 hover:bg-bg-secondary/50'
                  }`}
              >
                {t('msg.questionOther')}
              </button>
            </div>

            {/* Other text input */}
            {useOther[currentIdx] && (
              <div className="mb-3">
                <input
                  type="text"
                  value={otherText[currentIdx] || ''}
                  onChange={(e) => setOtherText((p) => ({ ...p, [currentIdx]: e.target.value }))}
                  placeholder={t('msg.questionOtherPlaceholder')}
                  autoFocus
                  data-testid={`ask-question-other-input-${currentIdx}`}
                  className="w-full max-w-xs px-3 py-1.5 rounded-md text-xs
                    bg-transparent border border-border-subtle
                    focus:border-border-focus outline-none text-text-primary
                    placeholder:text-text-tertiary transition-smooth"
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      if (hasCurrentSelection) handleConfirm();
                    }
                  }}
                />
              </div>
            )}

            {/* Error state */}
            {isFailed && message.interactionError && (
              <div className="mb-2 text-[11px] text-error bg-error/5 rounded-md px-2.5 py-1.5
                border border-error/20">
                {message.interactionError}
              </div>
            )}

            {/* Awaiting-sync hint (Phase 4 §5.3 S3) */}
            {awaitingSdkPatch && showRetryHint && (
              <div className="mb-2 flex items-center justify-between gap-3 text-[11px] text-warning bg-warning/5 rounded-md px-2.5 py-1.5
                border border-warning/20">
                <span>{t('msg.questionAwaitingSync')}</span>
                <button
                  type="button"
                  onClick={() => void recoverStuckInteraction()}
                  data-testid="ask-question-release-stuck"
                  className="flex-shrink-0 rounded px-2 py-1 font-semibold border border-warning/30 hover:bg-warning/10"
                >
                  {t('msg.questionReleaseStuck')}
                </button>
              </div>
            )}

            {/* Action buttons */}
            <div className="flex items-center gap-2">
              <button
                onClick={handleConfirm}
                disabled={!hasCurrentSelection || isSending || awaitingSdkPatch}
                data-testid="ask-question-confirm"
                className={`px-4 py-1.5 rounded-md text-xs font-semibold
                  bg-accent text-text-inverse hover:bg-accent-hover
                  transition-smooth cursor-pointer shadow-sm
                  disabled:opacity-30 disabled:cursor-not-allowed
                  ${isSending ? 'animate-pulse-soft' : ''}`}
              >
                {isSending
                  ? 'Sending...'
                  : awaitingSdkPatch
                    ? t('msg.questionLoading')
                    : currentIdx >= questions.length - 1 ? t('msg.questionSubmit') : t('msg.questionNext')}
              </button>
              <button
                onClick={handleSkip}
                disabled={isSending || awaitingSdkPatch}
                data-testid="ask-question-skip"
                className="px-3 py-1.5 rounded-md text-xs font-medium
                  text-text-tertiary hover:text-text-primary
                  hover:bg-bg-tertiary transition-smooth cursor-pointer
                  disabled:opacity-30 disabled:cursor-not-allowed"
              >
                {t('msg.questionSkip')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
