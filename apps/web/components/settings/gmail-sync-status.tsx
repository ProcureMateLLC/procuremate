'use client';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { gmailSyncProgressSchema } from '@/lib/mailbox/gmail/contracts';
const viewSchema = z.object({ available: z.boolean(), progress: gmailSyncProgressSchema });
type View = z.infer<typeof viewSchema>;
const gapLabels: Record<string, string> = {
  extraction_result_unknown:
    'An extraction response is unresolved. Recovery checks the saved receipt without repeating the paid call.',
  extraction_budget_unavailable:
    'Not enough unreserved AI credit for extraction. Check AI usage before retrying.',
  extraction_model_unavailable:
    'The configured extraction model has no approved source budget. Upload evidence for manual review.',
  extraction_time_limit:
    'This document exceeded one worker run. Saved progress is retained; retry the source in Spend.',
  extraction_failed:
    'A document could not be extracted. Review the original or upload a clearer copy.',
  missing_or_invalid_attachment:
    'An attachment is missing or invalid. Upload the original file for review.',
  message_deleted_or_unavailable: 'A selected message was deleted or is unavailable.',
  no_readable_evidence:
    'A selected message had no readable evidence. Upload its invoice or receipt.',
};
async function read(id: string, signal?: AbortSignal, write = false) {
  const response = await fetch(
    `/api/mailbox/gmail/${id}/sync`,
    write
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'check' }),
        }
      : { cache: 'no-store', signal },
  );
  if (!response.ok) throw new Error('unavailable');
  const body: unknown = await response.json();
  return viewSchema.parse((body as { data?: unknown }).data);
}
export function GmailSyncStatus({ id, active }: { id: string; active: boolean }) {
  const [view, setView] = useState<View | null>(null),
    [error, setError] = useState(false),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void read(id, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) {
          setView(next);
          setError(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [id, active]);
  async function check() {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      setView(await read(id, undefined, true));
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  // No enabled polling controls while the independently gated capture pipeline
  // is unavailable. A failed health read is not an empty/caught-up mailbox.
  if (error)
    return (
      <p role="alert" className="text-body-sm">
        Mailbox progress could not be loaded. Reload settings to check recovery.
      </p>
    );
  if (!view?.available) return null;
  return (
    <div className="space-y-2">
      <p className="text-body-sm">
        {view.progress.phase === 'not_started'
          ? 'Selected mail has not been checked.'
          : view.progress.phase === 'idle'
            ? 'Selected message lists are up to date.'
            : 'Selected message history is still being checked.'}{' '}
        This is captured evidence, not complete spending coverage.
      </p>
      <p className="text-body-sm">
        {view.progress.pending} message candidates waiting for document capture;{' '}
        {view.progress.review} awaiting review; {view.progress.failed} failed.
      </p>
      {view.progress.review > 0 && (
        <a className="pm-teal-link" href="/reports/spend#purchase-review">
          Review captured documents
        </a>
      )}
      {view.progress.failed > 0 && (
        <p role="alert">
          Some evidence needs recovery. Review saved documents or retry the source in Spend; an
          unknown extraction result will not trigger another paid call automatically.
        </p>
      )}
      {view.progress.coverageGaps.length > 0 && (
        <p role="alert" className="text-body-sm">
          Some mailbox history was unavailable. A bounded rescan cannot prove complete coverage.
        </p>
      )}
      {view.progress.captureGaps.map((gap) => (
        <p role="alert" key={gap} className="text-body-sm">
          {gapLabels[gap] ??
            `Evidence coverage gap: ${gap.replaceAll('_', ' ')}. Check the original or upload it for review.`}
        </p>
      ))}
      {view.progress.error && (
        <p role="alert" className="text-body-sm">
          {view.progress.error === 'retry_exhausted'
            ? 'Automatic retries stopped. Check the connection and retry.'
            : view.progress.error === 'needs_reauth'
              ? 'Reconnect Gmail before checking again.'
              : 'The last check failed. Pending evidence is retained for recovery.'}
        </p>
      )}
      <Button variant="secondary" disabled={busy || !active} onClick={() => void check()}>
        {busy ? 'Checking selected mail…' : 'Check selected mail'}
      </Button>
    </div>
  );
}
