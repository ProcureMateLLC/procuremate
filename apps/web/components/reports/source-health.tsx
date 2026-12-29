'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import type { SourceHealth } from '@/lib/sources/processing';
import { sourceCaptureState } from '@/lib/sources/health';

const labels = { file: 'Purchase files', gmail: 'Gmail', clover: 'Clover', square: 'Square' };
const states = {
  pending: 'Authorization pending',
  active: 'Connected',
  paused: 'Paused',
  needs_reauth: 'Reconnect required',
  revocation_pending: 'Disconnecting — revocation pending',
  disconnected: 'Disconnected',
};
const date = (value: string | null) => (value ? new Date(value).toLocaleString() : 'None yet');

function CaptureSchedule({ source }: { source: SourceHealth[number] }) {
  const state = sourceCaptureState(source);
  if (state === 'inactive') return null;
  if (state === 'manual') return <p>Uploaded files have no scheduled capture.</p>;
  const at = date(source.poll?.nextAttemptAt ?? null);
  const messages = {
    unknown: 'Capture schedule unavailable. Check the connection settings.',
    running: 'Source work is in progress. Coverage is not yet confirmed.',
    stopped: 'Capture stopped after its retry limit. Review the connection to recover.',
    overdue: `Capture overdue since ${at}. Captured evidence may be stale.`,
    pending: `First capture is pending since ${at}. Coverage is not yet known.`,
    retry_scheduled: `Next capture retry is scheduled for ${at}.`,
    scheduled: `Next capture is scheduled for ${at}. This does not establish complete coverage.`,
  };
  return (
    <>
      <p>{messages[state]}</p>
      {['unknown', 'stopped', 'overdue', 'pending'].includes(state) && (
        <Link className="pm-btn is-ghost" href="/settings/purchasing">
          Review capture settings
        </Link>
      )}
    </>
  );
}

export function SourceHealthPanel({
  sources,
  unavailable = false,
}: {
  sources: SourceHealth;
  unavailable?: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function act(id: string, action: 'pause' | 'resume' | 'disconnect' | 'retry') {
    setBusy(id);
    setError(null);
    try {
      const response = await fetch(`/api/buy/sources/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const body: unknown = await response.json();
      if (!response.ok || !body || typeof body !== 'object' || !('ok' in body) || body.ok !== true)
        throw new Error('Source change could not be saved. Reload and try again.');
      router.refresh();
    } catch {
      setError('Source change could not be saved. Reload and try again.');
    } finally {
      setBusy(null);
    }
  }
  return (
    <section className="pm-home-card" aria-labelledby="purchase-sources-title">
      <h2 id="purchase-sources-title">Connected sources</h2>
      <p>
        These sources show captured evidence. They do not establish complete company spending or
        payment.
      </p>
      {unavailable ? (
        <p role="alert">Source health could not be loaded. Reload to try again.</p>
      ) : sources.length === 0 ? (
        <p>No sources connected. You can still upload a purchase file or review an invoice.</p>
      ) : (
        sources.map((source) => (
          <div key={source.id} className="pm-home-row" data-source-id={source.id}>
            <div>
              <h3>{labels[source.provider]}</h3>
              <p>{states[source.status]}</p>
              <CaptureSchedule source={source} />
              <p>
                Last successful capture: {date(source.lastSuccessAt)}. Latest captured event:{' '}
                {date(source.sourceEffectiveAt)}.
              </p>
              <p>
                {source.pending} pending · {source.review} awaiting review · {source.failed} failed
              </p>
              {source.timing?.oldestPendingAt && (
                <p>Oldest capture waiting since {date(source.timing.oldestPendingAt)}.</p>
              )}
              {source.timing?.oldestReviewAt && (
                <p>Earliest measured review waiting since {date(source.timing.oldestReviewAt)}.</p>
              )}
              {!!source.timing?.unmeasuredReview && (
                <p>
                  {source.timing.unmeasuredReview}{' '}
                  {source.timing.unmeasuredReview === 1 ? 'older review has' : 'older reviews have'}{' '}
                  no measured start time.
                </p>
              )}
              {source.timing && <p>Provider delivery time is not measured by these waits.</p>}
              {source.lastErrorCode && (
                <p role="status">
                  {source.lastErrorCode === 'needs_reauth'
                    ? 'Reconnect this account to continue capture.'
                    : 'Capture needs attention. Retained evidence is kept for recovery.'}
                </p>
              )}
            </div>
            <div>
              {source.status === 'active' && (
                <button
                  className="pm-btn"
                  disabled={busy !== null}
                  onClick={() => void act(source.id, 'pause')}
                >
                  Pause
                </button>
              )}
              {source.status === 'paused' && (
                <button
                  className="pm-btn"
                  disabled={busy !== null}
                  onClick={() => void act(source.id, 'resume')}
                >
                  Resume
                </button>
              )}
              {source.status === 'active' && source.failed > 0 && (
                <button
                  className="pm-btn"
                  disabled={busy !== null}
                  onClick={() => void act(source.id, 'retry')}
                >
                  Retry failed capture
                </button>
              )}
              {!['disconnected', 'revocation_pending'].includes(source.status) && (
                <button
                  className="pm-btn"
                  disabled={busy !== null}
                  onClick={() => void act(source.id, 'disconnect')}
                >
                  Disconnect
                </button>
              )}
            </div>
          </div>
        ))
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
