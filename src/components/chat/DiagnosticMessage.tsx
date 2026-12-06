import type { ChatMessage } from '../../stores/chatStore';
import { runtimeDiagnosticDetails, runtimeDiagnosticKind } from '../../lib/runtime-diagnostics';
import { useT } from '../../lib/i18n';

/** Runtime output has a system identity. Raw details are opt-in plain text. */
export function DiagnosticMessage({ message }: { message: ChatMessage }) {
  const t = useT();
  const kind = runtimeDiagnosticKind(message.content, message.isApiErrorMessage === true);
  const failed = kind === 'compact' || kind === 'compactFailed' || kind === 'error';
  return (
    <div className="ml-[72px] mr-[72px] rounded-lg border border-border-subtle px-3 py-2 text-sm"
      data-testid="runtime-diagnostic" role={failed ? 'alert' : 'status'}>
      <p className="text-text-secondary">{t(`diagnostic.${kind}`)}</p>
      {kind === 'compact' && <p className="mt-1 text-xs text-text-muted">{t('diagnostic.compactHelp')}</p>}
      {kind === 'compactFailed' && <p className="mt-1 text-xs text-text-muted">{t(
        /reasoning_extraction/i.test(message.content) ? 'diagnostic.compactRefusedHelp' : 'diagnostic.compactFailedHelp'
      )}</p>}
      <details className="mt-1 text-xs text-text-tertiary">
        <summary className="cursor-pointer">{t('diagnostic.details')}</summary>
        <pre className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{runtimeDiagnosticDetails(message.content)}</pre>
      </details>
    </div>
  );
}
