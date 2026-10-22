const INBOX_DIRECTIVE = '::inbox-item{';
const ATTENTION_DIRECTIVE = '::automation-needs-attention{';
const FAILURE_DIRECTIVE = '::automation-failed{';

/**
 * The final inbox directive is a control record consumed by the scheduler, not
 * part of the user-facing report. Only strip a complete final directive so a
 * literal example in the middle of an answer remains visible.
 */
export function stripFinalInboxDirective(output: string): string {
  const markers = [INBOX_DIRECTIVE, ATTENTION_DIRECTIVE, FAILURE_DIRECTIVE];
  const candidates = markers.map((marker) => {
    const lineMarker = output.lastIndexOf(`\n${marker}`);
    return lineMarker >= 0 ? lineMarker + 1 : output.startsWith(marker) ? 0 : -1;
  });
  const start = Math.max(...candidates);
  if (start < 0) return output;

  const suffix = output.slice(start).trim();
  if (!markers.some((marker) => suffix.startsWith(marker))
    || !suffix.endsWith('}')
    || suffix.split(/\r?\n/).length !== 1) return output;
  return output.slice(0, start).trimEnd();
}

// Older builds used this exact budget only for the tool-free verifier. Keep
// the task report available and route recovery to verification, not replay.
export function needsCompletionReview(run: { status: string; output: string; error?: string | null }): boolean {
  return run.status === 'REVIEW_PENDING' || (run.status === 'FAILED' && !!run.output.trim()
    && run.error === "API Error: Claude's response exceeded the 2048 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.");
}
