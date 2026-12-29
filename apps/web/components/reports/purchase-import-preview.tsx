'use client';
import { useId, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type {
  RetainedPurchaseFileView,
  SavedPurchaseFile,
  PurchaseFileTarget,
} from '@/lib/sources/purchase-files';
import type { importPurchaseFile, importReviewSchema } from '@/lib/purchasing/file-import-load';
import type { z } from 'zod';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import {
  IMPORT_FIELDS,
  IMPORT_MAX_BYTES,
  readPurchaseFile,
  previewPurchaseFile,
  type ImportMapping,
  type PurchaseFilePreview,
} from '@/lib/purchasing/file-import';

const labels: Record<keyof ImportMapping, string> = {
  id: 'Stable record ID',
  kind: 'Record type',
  date: 'Original date (YYYY-MM-DD)',
  supplier: 'Supplier',
  currency: 'Currency code',
  exponent: 'Currency decimal places',
  amountMinor: 'Exact amount in minor units',
  reference: 'Invoice/reference number',
  description: 'Description',
  category: 'Explicit category',
  relatedRecordId: 'Related record ID',
  inventoryItemId: 'Exact existing inventory item ID (optional)',
};
const initial: ImportMapping = {
  id: '',
  kind: '',
  date: '',
  supplier: '',
  currency: '',
  exponent: '',
  amountMinor: '',
  reference: null,
  description: null,
  category: null,
  relatedRecordId: null,
  inventoryItemId: null,
};

type PostResult = Awaited<ReturnType<typeof importPurchaseFile>>;
type Review = z.infer<typeof importReviewSchema>;
async function api<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(
    url,
    body === undefined
      ? undefined
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
  );
  const payload = (await response.json()) as { ok: boolean; data?: T; error?: { message: string } };
  if (!response.ok || !payload.ok || payload.data === undefined)
    throw new Error(payload.error?.message ?? 'Request failed. Your review is kept; retry.');
  return payload.data;
}

export function PurchaseImportPreview({ savedFiles = [] }: { savedFiles?: SavedPurchaseFile[] }) {
  const router = useRouter();
  const id = useId();
  const readVersion = useRef(0);
  const [file, setFile] = useState<{
    name: string;
    format: 'csv' | 'json';
    content: string;
    columns: string[];
  } | null>(null);
  const [mapping, setMapping] = useState<ImportMapping>(initial);
  const [result, setResult] = useState<PurchaseFilePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [namespace, setNamespace] = useState('purchase-files');
  const [rights, setRights] = useState(false);
  const [personalization, setPersonalization] = useState(false);
  const [cohortAuthorizationId, setCohortAuthorizationId] = useState('');
  const [retained, setRetained] = useState<RetainedPurchaseFileView | null>(null);
  const [posted, setPosted] = useState<PostResult | null>(null);
  const [decisions, setDecisions] = useState<Record<string, Review>>({});
  const [targets, setTargets] = useState<PurchaseFileTarget[]>([]);
  function clearRetained() {
    setRetained(null);
    setPosted(null);
    setDecisions({});
    setTargets([]);
  }
  async function read(file: File | undefined) {
    const version = ++readVersion.current;
    setResult(null);
    setError(null);
    setFile(null);
    setCohortAuthorizationId('');
    setMapping(initial);
    clearRetained();
    if (!file) return;
    try {
      if (file.size > IMPORT_MAX_BYTES) throw new Error('Choose a CSV or JSON file up to 256 KiB');
      const format = /\.csv$/i.test(file.name) ? 'csv' : /\.json$/i.test(file.name) ? 'json' : null;
      if (!format) throw new Error('Choose a CSV or JSON file');
      let content: string;
      try {
        content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
          await file.arrayBuffer(),
        );
      } catch {
        throw new Error('Choose a UTF-8 file; its original bytes could not be read safely.');
      }
      const table = readPurchaseFile(format, content);
      if (version !== readVersion.current) return;
      setFile({ name: file.name, format, content, columns: table.columns });
      setMapping(
        Object.fromEntries(
          IMPORT_FIELDS.map((key) => [key, table.columns.includes(key) ? key : initial[key]]),
        ) as ImportMapping,
      );
    } catch (e) {
      if (version === readVersion.current)
        setError(e instanceof Error ? e.message : 'File could not be read');
    }
  }
  async function preview() {
    if (!file) return;
    setBusy(true);
    setError(null);
    setResult(null);
    clearRetained();
    try {
      const response = await fetch('/api/buy/purchase-import/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ format: file.format, content: file.content, mapping }),
      });
      const body = (await response.json()) as {
        ok: boolean;
        data?: PurchaseFilePreview;
        error?: { message: string };
      };
      if (!response.ok || !body.ok || !body.data)
        throw new Error(
          body.error?.message ?? 'Preview unavailable. Your file and mapping are kept; retry.',
        );
      setResult(body.data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Preview unavailable. Retry.');
    } finally {
      setBusy(false);
    }
  }
  function restoreRetained(value: RetainedPurchaseFileView) {
    const table = readPurchaseFile(value.format, value.content);
    setRetained(value);
    setNamespace(value.namespace);
    setMapping(value.mapping);
    setRights(true);
    setPersonalization(value.ownPersonalization);
    setFile({
      name: 'Saved purchase file',
      format: value.format,
      content: value.content,
      columns: table.columns,
    });
    setResult(
      previewPurchaseFile({ format: value.format, content: value.content, mapping: value.mapping }),
    );
    setPosted(null);
    setDecisions({});
    setTargets([]);
  }
  async function save() {
    if (!file || !rights) return;
    setBusy(true);
    setError(null);
    try {
      restoreRetained(
        await api<RetainedPurchaseFileView>('/api/buy/purchase-import', {
          format: file.format,
          content: file.content,
          mapping,
          namespace,
          sourceRights: rights,
          ownPersonalization: personalization,
          ...(cohortAuthorizationId.trim()
            ? { cohortAuthorizationId: cohortAuthorizationId.trim() }
            : {}),
        }),
      );
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'File could not be saved. Retry.');
    } finally {
      setBusy(false);
    }
  }
  async function resume(fileId: string) {
    setBusy(true);
    setError(null);
    try {
      const path = `/api/buy/purchase-import/${fileId}`;
      let value = await api<RetainedPurchaseFileView>(path);
      if (value.state === 'failed')
        throw new Error(
          'Use Retry failed capture under Connected sources, then open this review again.',
        );
      if (value.document === null)
        value = await api<RetainedPurchaseFileView>(path, { action: 'prepare' });
      restoreRetained(value);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Saved review unavailable. Retry.');
    } finally {
      setBusy(false);
    }
  }
  async function confirm() {
    if (!retained) return;
    setBusy(true);
    setError(null);
    setTargets([]);
    try {
      const value = await api<PostResult>(`/api/buy/purchase-import/${retained.fileId}`, {
        expectedHash: retained.hash,
        reviewed: true,
        decisions: Object.values(decisions),
      });
      setPosted(value);
      router.refresh();
      if (value.state === 'needs_review') {
        const record = result?.records.find((r) => r.id === value.pendingRecordId);
        if (record && record.kind !== 'purchase')
          setTargets(
            await api<PurchaseFileTarget[]>(
              `/api/buy/purchase-import/${retained.fileId}?targetsFor=${encodeURIComponent(record.id)}`,
            ),
          );
      }
    } catch (e) {
      setError(
        e instanceof Error ? e.message : 'Confirmation failed. Retained records can be retried.',
      );
    } finally {
      setBusy(false);
    }
  }
  const pendingId = posted?.state === 'needs_review' ? posted.pendingRecordId : null;
  const pending = result?.records.find((record) => record.id === pendingId);
  const pendingReceipt = posted?.receipts.find((row) => row.recordId === pendingId)?.receipt;
  function choose(value: Partial<Review>) {
    if (!pendingId) return;
    setDecisions((old) => ({
      ...old,
      [pendingId]: {
        recordId: pendingId,
        distinctPurchase: false,
        linkClaimId: null,
        originalEventId: null,
        paymentTargetId: null,
        ...old[pendingId],
        ...value,
      },
    }));
  }
  return (
    <section className="pm-home-card spend-import" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`} className="pm-h2">
        Import a purchase or payment file
      </h2>
      <p>
        Preview up to 500 CSV/JSON records, save the original, then confirm the financial records.
        Purchases, payments and credits stay separate. This never changes stock.
      </p>
      {savedFiles.length > 0 && (
        <details>
          <summary>Saved file reviews</summary>
          <ul>
            {savedFiles.map((saved) => (
              <li key={saved.fileId}>
                {saved.namespace} · {saved.state} ·{' '}
                {new Date(saved.receivedAt).toLocaleDateString()}{' '}
                <button
                  className="pm-btn"
                  disabled={busy}
                  onClick={() => void resume(saved.fileId)}
                >
                  Open saved review
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
      <p>
        Use purchase, payment, credit or refund as the record type. Transfer, customer_sale and
        nonexpense rows are excluded. Amounts use exact minor units: USD 12.34 is 1234 with 2
        decimal places. JSON values must be strings.
      </p>
      <label htmlFor={`${id}-file`}>Purchase or payment file</label>
      <Input
        id={`${id}-file`}
        type="file"
        accept=".csv,.json"
        disabled={busy}
        onChange={(e) => {
          void read(e.target.files?.[0]);
        }}
      />
      {file && (
        <fieldset disabled={busy}>
          <legend>Map columns in {file.name}</legend>
          <div className="spend-import-fields">
            {IMPORT_FIELDS.map((field, index) => (
              <div key={field}>
                <label htmlFor={`${id}-${field}`}>
                  {labels[field]}
                  {index < 7 ? ' (required)' : ' (optional)'}
                </label>
                <Select
                  id={`${id}-${field}`}
                  value={mapping[field] ?? ''}
                  onChange={(e) => {
                    setResult(null);
                    clearRetained();
                    setMapping({ ...mapping, [field]: e.target.value || (index < 7 ? '' : null) });
                  }}
                >
                  <option value="">{index < 7 ? 'Choose column' : 'Unknown / unallocated'}</option>
                  {file.columns.map((column) => (
                    <option key={column} value={column}>
                      {column}
                    </option>
                  ))}
                </Select>
              </div>
            ))}
          </div>
          <Button
            type="button"
            disabled={busy}
            onClick={() => {
              void preview();
            }}
          >
            {busy ? 'Checking file…' : 'Preview records'}
          </Button>
        </fieldset>
      )}
      {error && <p role="alert">{error}</p>}
      {result && (
        <div role="region" aria-label="File preview results" aria-live="polite">
          <p>
            {result.coverage.sourceRows} source rows · {result.coverage.financialRecords} financial
            records · {result.coverage.duplicateRows} repeated rows · {result.coverage.excludedRows}{' '}
            excluded rows
          </p>
          <p>Preview totals cover valid mapped rows only. These are not verified spend.</p>
          <p>
            {result.ready
              ? 'File mapping is valid. Financial matches and original credit/refund links still require review.'
              : 'Resolve the errors before importing.'}{' '}
            Product, quantity and buyer remain unknown; missing categories stay unallocated.
          </p>
          {result.totals.map((t) => (
            <p key={`${t.currency}:${t.exponent}`}>
              {t.currency} (minor units; {t.exponent} decimal places): purchases {t.purchases};
              credits {t.credits}; payments {t.payments}; refunds {t.refunds}.
            </p>
          ))}
          {result.issues.length > 0 && (
            <ul>
              {result.issues.map((issue, i) => (
                <li key={i}>
                  Row {issue.row}: {issue.message}
                </li>
              ))}
            </ul>
          )}
          <details>
            <summary>Review financial records</summary>
            <ul>
              {result.records.map((r) => (
                <li key={r.id}>
                  {r.id} · {r.kind} · {r.date} · {r.supplier} · {r.amountMinor} {r.currency} minor
                  units · {r.category ?? 'Unallocated category'}
                  {r.inventoryItemId && <> · Exact inventory item: {r.inventoryItemId}</>}
                </li>
              ))}
            </ul>
          </details>
          {result.excluded.length > 0 && (
            <details>
              <summary>Excluded rows</summary>
              <ul>
                {result.excluded.map((r) => (
                  <li key={r.row}>
                    Row {r.row}: {r.kind}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {!retained && result.ready && (
            <fieldset disabled={busy}>
              <legend>Save this source for review</legend>
              <label htmlFor={`${id}-namespace`}>Source name for stable record IDs</label>
              <Input
                id={`${id}-namespace`}
                value={namespace}
                onChange={(e) => setNamespace(e.target.value)}
              />
              <p>
                Use the same source name on later files from the same system so overlapping record
                IDs match. Lowercase letters, numbers, hyphens and underscores only.
              </p>
              <label>
                <input
                  type="checkbox"
                  checked={rights}
                  onChange={(e) => setRights(e.target.checked)}
                />{' '}
                I have permission to retain this file and use it for this workspace’s purchasing
                reports.
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={personalization}
                  onChange={(e) => setPersonalization(e.target.checked)}
                />{' '}
                Also allow these records for this workspace’s repeat-purchase suggestions.
              </label>
              <details>
                <summary>Reviewed industry-data permission (optional)</summary>
                <p>
                  A separately authorized human reviewer must issue a receipt for this original file
                  before upload. Organization-owner opt-in is also required. This does not enable
                  industry suggestions or authorize old files.
                </p>
                <label htmlFor={`${id}-cohort-receipt`}>Prospective file permission receipt</label>
                <Input
                  id={`${id}-cohort-receipt`}
                  value={cohortAuthorizationId}
                  onChange={(e) => setCohortAuthorizationId(e.target.value)}
                />
              </details>
              <Button
                disabled={busy || !rights || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(namespace)}
                onClick={() => void save()}
              >
                Save for review
              </Button>
            </fieldset>
          )}
          {retained && (
            <div aria-live="polite">
              <p>
                Original file retained. Confirmation records captured financial evidence; it does
                not receive stock or infer payment.
              </p>
              {retained.document === null ? (
                <Button disabled={busy} onClick={() => void save()}>
                  Retry file processing
                </Button>
              ) : (
                <Button
                  disabled={busy || posted?.state === 'complete'}
                  onClick={() => void confirm()}
                >
                  Confirm financial records
                </Button>
              )}
              {posted?.state === 'complete' && (
                <p role="status">
                  Financial records saved. Reports show captured spend. Payment remains unknown
                  without payment evidence. Stock is unchanged.
                </p>
              )}
              {posted?.state === 'needs_review' && (
                <div role="region" aria-label="Resolve imported record">
                  <p>
                    {posted.pendingRecordId}: {posted.reason}. Earlier confirmed records are
                    retained and will not be duplicated on retry.
                  </p>
                  {pendingReceipt?.candidates && (
                    <>
                      <label htmlFor={`${id}-match`}>
                        {pending?.kind === 'purchase'
                          ? 'Link existing purchase or keep separate'
                          : 'Link existing financial record or keep separate'}
                      </label>
                      <Select
                        id={`${id}-match`}
                        value={
                          decisions[pendingId!]?.distinctPurchase
                            ? 'separate'
                            : (decisions[pendingId!]?.linkClaimId ?? '')
                        }
                        onChange={(e) =>
                          choose({
                            distinctPurchase: e.target.value === 'separate',
                            linkClaimId:
                              e.target.value && e.target.value !== 'separate'
                                ? e.target.value
                                : null,
                          })
                        }
                      >
                        <option value="">Choose a match</option>
                        {pendingReceipt.candidates.map((candidate) => (
                          <option key={candidate.claimId} value={candidate.claimId}>
                            {candidate.identity.supplier} · {candidate.identity.businessDate} ·{' '}
                            {candidate.identity.grossMinor} {candidate.identity.currency} minor
                            units
                          </option>
                        ))}
                        <option value="separate">
                          {pending?.kind === 'purchase'
                            ? 'I verified this is a separate purchase'
                            : 'I verified this is a separate financial record'}
                        </option>
                      </Select>
                    </>
                  )}
                  {targets.length > 0 && (
                    <>
                      <label htmlFor={`${id}-original`}>
                        Original {pending?.kind === 'refund' ? 'payment' : 'purchase'}
                      </label>
                      <Select
                        id={`${id}-original`}
                        value={
                          (pending?.kind === 'payment'
                            ? decisions[pendingId!]?.paymentTargetId
                            : decisions[pendingId!]?.originalEventId) ?? ''
                        }
                        onChange={(e) =>
                          choose(
                            pending?.kind === 'payment'
                              ? { paymentTargetId: e.target.value || null }
                              : { originalEventId: e.target.value || null },
                          )
                        }
                      >
                        <option value="">Choose the original record</option>
                        {targets.map((target) => (
                          <option key={target.eventId} value={target.eventId}>
                            {target.supplier} · {target.date} · {target.amountMinor}{' '}
                            {target.currency} minor units
                          </option>
                        ))}
                      </Select>
                    </>
                  )}
                  {pending?.kind !== 'purchase' && targets.length === 0 && (
                    <p>
                      No compatible original record is available yet. Save this review and record
                      the original purchase or payment first.
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
          <p>
            For an invoice or receipt,{' '}
            <Link className="pm-teal-link" href="/buy?tab=receiving&add=1&mode=purchase-review">
              open purchase review
            </Link>{' '}
            instead. Receiving stock stays separate.
          </p>
        </div>
      )}
    </section>
  );
}
