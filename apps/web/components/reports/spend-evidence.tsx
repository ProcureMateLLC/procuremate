'use client';
import { useState } from 'react';
import { z } from 'zod';
import { PurchaseReviewDocument } from '@/components/invoices/purchase-review-document';
import { track } from '@/lib/analytics/track';
import type { SpendFact, SpendRequest } from '@/lib/reports/spend-metrics';
const evidenceSchema = z.object({
  factId: z.uuid(),
  claimId: z.uuid(),
  provider: z.string(),
  revision: z.string(),
  reviewId: z.uuid().nullable(),
  evidence: z.object({
    id: z.uuid(),
    document_id: z.string(),
    document_type: z.string(),
    business_date: z.string(),
    source_occurred_at: z.string().nullable(),
    ingested_at: z.string(),
    transform_version: z.string(),
    invoice_id: z.uuid().nullable(),
  }),
});
export function SpendEvidence({ fact, scope }: { fact: SpendFact; scope: SpendRequest }) {
  const [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null),
    [data, setData] = useState<z.infer<typeof evidenceSchema> | null>(null);
  async function load() {
    setOpen(true);
    if (data) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(
        '/api/reports/spend-v1/evidence?' +
          new URLSearchParams({ factId: fact.id, scope: JSON.stringify(scope) }).toString(),
        { cache: 'no-store' },
      );
      const body = (await response.json()) as {
        ok?: boolean;
        data?: unknown;
        error?: { message?: string };
      };
      if (!response.ok || !body.ok)
        throw new Error(body.error?.message ?? 'Evidence could not be loaded.');
      const parsed = evidenceSchema.parse(body.data);
      if (parsed.factId !== fact.id || parsed.claimId !== fact.claimId)
        throw new Error('Evidence did not match this purchase.');
      setData(parsed);
      track('spend_evidence_opened', { factId: fact.id });
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Evidence could not be loaded.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="rep-spend-evidence">
      <button
        className="pm-btn"
        type="button"
        aria-expanded={open}
        disabled={busy}
        onClick={() => (open ? setOpen(false) : void load())}
      >
        {busy
          ? 'Loading evidence…'
          : open
            ? 'Hide evidence'
            : fact.productId
              ? 'View evidence'
              : 'Review unallocated evidence'}
      </button>
      {open ? (
        <div>
          {error ? (
            <p role="alert">
              {error}{' '}
              <button className="pm-btn" onClick={() => void load()}>
                Retry evidence
              </button>
            </p>
          ) : null}
          {data ? (
            <>
              <dl>
                <dt>Source</dt>
                <dd>
                  {data.provider} · {data.evidence.document_type.replaceAll('_', ' ')}
                </dd>
                <dt>Document reference</dt>
                <dd>{data.evidence.document_id}</dd>
                <dt>Original business date</dt>
                <dd>{data.evidence.business_date}</dd>
                <dt>Recorded</dt>
                <dd>{data.evidence.ingested_at}</dd>
              </dl>
              {fact.productId === null ? (
                <p>
                  This expense remains in spend. Its exact inventory product is unassigned; check
                  the source before requesting an allocation correction.
                </p>
              ) : null}
              {data.reviewId ? (
                <PurchaseReviewDocument id={data.reviewId} />
              ) : (
                <p>
                  The original source is not available in the capture viewer. Use the document
                  reference above with your purchasing records.
                </p>
              )}
              <p className="pm-type-callout mt-2 text-ink-2">
                Reviewing this source does not post a purchase, payment or receipt.
              </p>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
