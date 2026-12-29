'use client';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import type { InvoiceDocumentV2 } from '@procuremate/shared-types';
import { purchaseReviewApi, type PurchaseReviewApi } from '@/lib/invoices/purchase-review-client';
import {
  reviewDocument,
  type ReviewChoice,
  type ReviewContext,
  type ReviewRequest,
  type ReviewPurpose,
  type reviewListSchema,
} from '@/lib/invoices/purchase-review';
import { PurchaseReviewDocument } from './purchase-review-document';
import { PurchaseReviewLines } from './purchase-review-lines';
import { PurchaseReviewFinancial } from './purchase-review-financial';
import { formatFinancialAmount } from '@/lib/invoices/purchase-review-financial';

const candidateSchema = z.object({
  claimId: z.uuid(),
  identity: z.object({
    supplier: z.string(),
    businessDate: z.string(),
    reference: z.string().nullable(),
    grossMinor: z.string(),
    currency: z.string(),
    exponent: z.number().int().min(0).max(18),
  }),
});
function exactAmount(minor: string, exponent: number) {
  return formatFinancialAmount(minor, exponent);
}
export function PurchaseReviewFlow({
  onCancel,
  onReceive,
  api = purchaseReviewApi,
}: {
  onCancel: () => void;
  onReceive: (document: InvoiceDocumentV2) => void;
  api?: PurchaseReviewApi;
}) {
  const [context, setContext] = useState<ReviewContext | null>(null);
  const [document, setDocument] = useState<InvoiceDocumentV2 | null>(null);
  const [choices, setChoices] = useState<ReviewChoice[]>([]);
  const [checked, setChecked] = useState(false);
  const [paymentChecked, setPaymentChecked] = useState(false);
  const [purpose, setPurpose] = useState<ReviewPurpose>('financial_document');
  const [list, setList] = useState<z.infer<typeof reviewListSchema>>({ reviews: [], next: null });
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [dirty, setDirty] = useState(false);
  const pending = useRef<ReviewRequest | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const accept = (next: ReviewContext) => {
    setContext(next);
    setDocument(next.draft.document);
    setChoices(next.draft.choices);
    setChecked(next.draft.checkedSource);
    setPaymentChecked(next.draft.paymentEvidenceChecked ?? false);
    setPurpose(next.draft.purpose ?? 'financial_document');
    setDirty(false);
  };
  useEffect(() => {
    let active = true;
    void api
      .list()
      .then((result) => {
        if (active) setList(result);
      })
      .catch((problem: unknown) => {
        if (active)
          setError(problem instanceof Error ? problem.message : 'Saved reviews unavailable.');
      });
    return () => {
      active = false;
    };
  }, [api]);
  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setStatus('');
    try {
      await task();
    } catch (problem) {
      setStatus('');
      setError(problem instanceof Error ? problem.message : 'Review could not be saved.');
      requestAnimationFrame(() =>
        root.current?.querySelector<HTMLElement>('[role="alert"]')?.focus(),
      );
    } finally {
      setBusy(false);
    }
  }
  async function upload() {
    if (!file) return;
    await run(async () => {
      if (pending.current?.action !== 'create') {
        setStatus('Reading source…');
        const extracted = await api.extract(file);
        pending.current = {
          action: 'create',
          id: crypto.randomUUID(),
          requestId: crypto.randomUUID(),
          revision: 0,
          sourcePath: extracted.file_path,
          document: extracted.extracted,
        };
      }
      setStatus('Saving review draft…');
      const saved = await api.write(pending.current);
      accept(await api.load(saved.id));
      pending.current = null;
      setStatus('Draft saved. Check the source before confirming a purchase.');
    });
  }
  async function decide(
    action: 'save' | 'confirm' | 'reject',
    distinctPurchase = false,
    linkClaimId: string | null = null,
  ) {
    if (!context || !document) return;
    await run(async () => {
      const base = {
        id: context.draft.id,
        revision: context.draft.revision,
        requestId: crypto.randomUUID(),
      };
      const input: ReviewRequest =
        action === 'reject'
          ? { ...base, action }
          : action === 'save'
            ? {
                ...base,
                action,
                document,
                choices,
                checkedSource: checked,
                paymentEvidenceChecked: paymentChecked,
                purpose,
              }
            : {
                ...base,
                action,
                document,
                choices,
                checkedSource: checked,
                paymentEvidenceChecked: paymentChecked,
                purpose,
                distinctPurchase,
                linkClaimId,
              };
      // Retain the exact command when the response is lost; edits clear this retry.
      const sameCommand =
        pending.current &&
        JSON.stringify({ ...pending.current, requestId: '' }) ===
          JSON.stringify({ ...input, requestId: '' });
      if (!sameCommand) pending.current = input;
      if (!pending.current) return;
      const saved = await api.write(pending.current);
      pending.current = null;
      setContext({ ...context, draft: saved });
      setDocument(saved.document);
      setChoices(saved.choices);
      setChecked(saved.checkedSource);
      setPaymentChecked(saved.paymentEvidenceChecked ?? false);
      setPurpose(saved.purpose ?? purpose);
      setDirty(false);
      setStatus(
        saved.state === 'confirmed'
          ? purpose === 'order_confirmation'
            ? 'Order commitment recorded. No purchase, payment or stock was added.'
            : purpose === 'cancellation'
              ? 'Cancellation evidence recorded. The commitment was reduced; purchases, payments and stock have not changed.'
              : document.document_type === 'credit_note'
                ? 'Supplier credit recorded. No payment or stock changed.'
                : document.document_type === 'statement'
                  ? 'Payment evidence recorded. No payment was sent and stock has not changed.'
                  : 'Purchase confirmed. Stock and payment have not changed.'
          : saved.state === 'linked'
            ? purpose === 'shipment'
              ? 'Shipment evidence linked. Receipt, payment, arrival and stock have not changed.'
              : 'Document linked. This financial record is counted once.'
            : saved.state === 'rejected'
              ? 'Document rejected. Nothing was posted.'
              : saved.state === 'needs_review'
                ? 'Possible duplicate. Choose Link or a separate record.'
                : 'Saved for later. This draft is excluded from verified spend.',
      );
    });
  }
  const changeDocument = (value: InvoiceDocumentV2) => {
    setDocument(value);
    setDirty(true);
    setChecked(false);
    setPaymentChecked(false);
    pending.current = null;
  };
  const changeChoices = (value: ReviewChoice[]) => {
    setChoices(value);
    setDirty(true);
    setChecked(false);
    setPaymentChecked(false);
    pending.current = null;
  };
  const terminal = context && ['confirmed', 'linked', 'rejected'].includes(context.draft.state);
  const financial =
    purpose === 'cancellation' ||
    purpose === 'shipment' ||
    (purpose === 'financial_document' &&
      (document?.document_type === 'credit_note' || document?.document_type === 'statement'));
  const trust = (() => {
    try {
      return document ? reviewDocument(document).trust : null;
    } catch {
      return { issues: ['Complete the source fields before saving.'] };
    }
  })();
  const candidates = z.array(candidateSchema).safeParse(context?.draft.result?.candidates);
  const noChanges = !dirty;
  return (
    <div ref={root} className="purchase-review">
      <h2>Review purchase</h2>
      <p>Review the original evidence. Purchases, orders, payments and receiving stay separate.</p>
      {error && (
        <p className="ai-error" role="alert" tabIndex={-1}>
          {error}{' '}
          {context && (
            <button
              className="pm-btn"
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  accept(await api.load(context.draft.id));
                  pending.current = null;
                  setStatus('Loaded the saved review.');
                })
              }
            >
              Reload saved review
            </button>
          )}
        </p>
      )}
      <p role="status" aria-live="polite">
        {status || (busy ? 'Working…' : '')}
      </p>
      {!context ? (
        <>
          <label>
            Invoice or receipt
            <input
              type="file"
              accept="application/pdf,image/png,image/jpeg,image/webp"
              disabled={busy}
              onChange={(e) => {
                const picked = e.target.files?.[0];
                if (picked) {
                  setFile(picked);
                  pending.current = null;
                }
              }}
            />
          </label>
          <button
            className="pm-btn is-primary"
            type="button"
            disabled={busy || !file}
            onClick={() => void upload()}
          >
            {busy ? 'Reading and saving…' : 'Upload for purchase review'}
          </button>
          <h3>Saved reviews</h3>
          {!list.reviews.length && <p>No saved reviews yet.</p>}
          {list.reviews.map((entry) => (
            <button
              className="purchase-review-saved pm-btn"
              key={entry.id}
              type="button"
              disabled={busy}
              onClick={() => void run(async () => accept(await api.load(entry.id)))}
            >
              {entry.supplier ?? 'Unknown supplier'} · {entry.date ?? 'Date unknown'} ·{' '}
              {entry.currency ?? 'Currency unknown'} {entry.gross ?? 'Amount unknown'} ·{' '}
              {entry.state.replace('_', ' ')}
            </button>
          ))}
          {list.next && (
            <button
              className="pm-btn"
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const next = await api.list(list.next!);
                  setList({ reviews: [...list.reviews, ...next.reviews], next: next.next });
                })
              }
            >
              More saved reviews
            </button>
          )}
        </>
      ) : (
        document && (
          <>
            <span
              className={`pm-pill ${context.draft.state === 'confirmed' || context.draft.state === 'linked' ? 'is-pos' : 'is-warn'}`}
            >
              {context.draft.state.replace('_', ' ')}
            </span>
            <div className="purchase-review-layout">
              {context.draft.sourcePath.endsWith('.mail-evidence.txt') && (
                <p role="note">
                  This preview contains extracted business fields, not the original email. Check the
                  original message in Gmail before confirming.
                </p>
              )}
              <PurchaseReviewDocument
                key={context.draft.id}
                id={context.draft.id}
                derived={context.draft.sourcePath.endsWith('.mail-evidence.txt')}
              />
              <div className="purchase-review-editor">
                <h3>
                  {document.vendor_name ?? 'Unknown supplier'} ·{' '}
                  {document.currency ?? 'Currency unknown'}{' '}
                  {document.amounts.gross ?? 'Gross unknown'}
                </h3>
                <p>
                  Printed paid amount: {document.amounts.paid_amount ?? 'Unknown'} · Balance due:{' '}
                  {document.amounts.balance_due ?? 'Unknown'}. These are document details, not
                  verified payments.
                </p>
                <fieldset disabled={busy || !!terminal} className="purchase-review-fields">
                  <legend>Document details</legend>
                  {context.draft.sourceKind && (
                    <p>
                      Mailbox hint: {context.draft.sourceKind.replaceAll('_', ' ')}. Check the
                      document itself; this hint does not authorize a purchase.
                    </p>
                  )}
                  <label>
                    Document type
                    <select
                      className="pm-input"
                      value={purpose === 'financial_document' ? document.document_type : purpose}
                      onChange={(e) => {
                        const selected = e.target.value;
                        const special = ['order_confirmation', 'shipment', 'cancellation'].includes(
                          selected,
                        );
                        setPurpose(special ? (selected as ReviewPurpose) : 'financial_document');
                        changeDocument({
                          ...document,
                          document_type: special
                            ? 'unknown'
                            : (selected as InvoiceDocumentV2['document_type']),
                        });
                        changeChoices([]);
                      }}
                    >
                      <option value="invoice">Invoice — purchase evidence</option>
                      <option value="receipt">Receipt — purchase evidence</option>
                      <option value="credit_note">Supplier credit — link original purchase</option>
                      <option value="statement">
                        Statement — verify payment evidence separately
                      </option>
                      <option value="unknown">Unknown — save for review</option>
                      <option value="order_confirmation">
                        Order confirmation — commitment only
                      </option>
                      <option value="shipment">Shipment notice — link original order</option>
                      <option value="cancellation">
                        Cancellation notice — link original order
                      </option>
                    </select>
                  </label>
                  <label>
                    Supplier
                    <input
                      className="pm-input"
                      value={document.vendor_name ?? ''}
                      placeholder="Unknown"
                      onChange={(e) =>
                        changeDocument({ ...document, vendor_name: e.target.value || null })
                      }
                    />
                  </label>
                  <label>
                    Original invoice date
                    <input
                      className="pm-input"
                      type="date"
                      value={document.invoice_date ?? ''}
                      onChange={(e) =>
                        changeDocument({ ...document, invoice_date: e.target.value || null })
                      }
                    />
                  </label>
                  <label>
                    Reference
                    <input
                      className="pm-input"
                      value={document.invoice_number ?? ''}
                      placeholder="Unknown"
                      onChange={(e) =>
                        changeDocument({ ...document, invoice_number: e.target.value || null })
                      }
                    />
                  </label>
                  <label>
                    Currency code
                    <input
                      className="pm-input"
                      maxLength={3}
                      value={document.currency ?? ''}
                      placeholder="Unknown"
                      onChange={(e) =>
                        changeDocument({
                          ...document,
                          currency: e.target.value.toUpperCase() || null,
                        })
                      }
                    />
                  </label>
                  {(['subtotal', 'gross', 'paid_amount', 'balance_due'] as const).map((key) => (
                    <label key={key}>
                      {key.replace('_', ' ')}
                      <input
                        className="pm-input"
                        inputMode="decimal"
                        value={document.amounts[key] ?? ''}
                        placeholder="Unknown"
                        onChange={(e) =>
                          changeDocument({
                            ...document,
                            amounts: { ...document.amounts, [key]: e.target.value || null },
                          })
                        }
                      />
                    </label>
                  ))}
                  {document.adjustments.map((entry, index) => (
                    <label key={index}>
                      {entry.kind} (signed amount)
                      <input
                        className="pm-input"
                        value={entry.amount ?? ''}
                        placeholder="Unknown"
                        onChange={(e) =>
                          changeDocument({
                            ...document,
                            adjustments: document.adjustments.map((adjustment, i) =>
                              i === index
                                ? { ...adjustment, amount: e.target.value || null }
                                : adjustment,
                            ),
                          })
                        }
                      />
                    </label>
                  ))}
                </fieldset>
                {trust && trust.issues.length > 0 && (
                  <ul aria-label="Document exceptions">
                    {trust.issues.map((issue, index) => (
                      <li key={index}>{issue}</li>
                    ))}
                  </ul>
                )}
                {!terminal && !financial && (
                  <div className="purchase-review-search">
                    <label>
                      Find an exact inventory product
                      <input
                        className="pm-input"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                      />
                    </label>
                    <button
                      className="pm-btn"
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          const result = await api.load(context.draft.id, search);
                          setContext({
                            ...context,
                            products: [
                              ...context.products.filter(
                                (p) => !result.products.some((other) => other.id === p.id),
                              ),
                              ...result.products,
                            ],
                            moreProducts: result.moreProducts,
                          });
                        })
                      }
                    >
                      Find product
                    </button>
                    {context.moreProducts && (
                      <p>More products are available. Search by name to narrow the list.</p>
                    )}
                  </div>
                )}
                {financial ? (
                  <PurchaseReviewFinancial
                    key={`${context.draft.id}:${purpose}:${document.document_type}:${document.amounts.gross?.startsWith('-')}`}
                    id={context.draft.id}
                    document={document}
                    choices={choices}
                    selected={context.financialTargets}
                    api={api}
                    disabled={busy || !!terminal}
                    cancellation={purpose === 'cancellation'}
                    shipment={purpose === 'shipment'}
                    onDocument={changeDocument}
                    onChoices={changeChoices}
                  />
                ) : (
                  <PurchaseReviewLines
                    document={document}
                    choices={choices}
                    context={context}
                    disabled={busy || !!terminal}
                    onDocument={changeDocument}
                    onChoices={changeChoices}
                  />
                )}
                {purpose === 'financial_document' &&
                  !financial &&
                  ['invoice', 'receipt'].includes(document.document_type) && (
                    <details open={choices.some((choice) => !!choice.financialEventId)}>
                      <summary>Match a recorded order (optional)</summary>
                      <PurchaseReviewFinancial
                        key={`${context.draft.id}:orders`}
                        id={context.draft.id}
                        document={document}
                        choices={choices}
                        selected={context.financialTargets}
                        api={api}
                        orderContext={context}
                        disabled={busy || !!terminal}
                        onDocument={changeDocument}
                        onChoices={changeChoices}
                      />
                    </details>
                  )}
                {!terminal && (
                  <>
                    {document.document_type === 'statement' && (
                      <label className="purchase-review-check">
                        <input
                          type="checkbox"
                          checked={paymentChecked}
                          disabled={busy}
                          onChange={(e) => {
                            setPaymentChecked(e.target.checked);
                            setDirty(true);
                            pending.current = null;
                          }}
                        />
                        I verified actual payment or refund evidence, not an invoice paid field or
                        statement balance
                      </label>
                    )}
                    <label className="purchase-review-check">
                      <input
                        type="checkbox"
                        checked={
                          document.completeness.all_lines_visible === true &&
                          document.completeness.pages_read === document.completeness.page_count
                        }
                        disabled={busy}
                        onChange={(e) =>
                          changeDocument({
                            ...document,
                            completeness: {
                              ...document.completeness,
                              all_lines_visible: e.target.checked,
                              pages_read: e.target.checked
                                ? document.completeness.page_count
                                : null,
                            },
                          })
                        }
                      />
                      All pages and lines are visible and included
                    </label>
                    <label>
                      Total source pages
                      <input
                        className="pm-input"
                        type="number"
                        min={1}
                        max={10000}
                        value={document.completeness.page_count ?? ''}
                        onChange={(e) =>
                          changeDocument({
                            ...document,
                            completeness: {
                              ...document.completeness,
                              page_count: e.target.value ? Number(e.target.value) : null,
                            },
                          })
                        }
                      />
                    </label>
                    <label className="purchase-review-check">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy}
                        onChange={(e) => {
                          setChecked(e.target.checked);
                          setDirty(true);
                          pending.current = null;
                        }}
                      />
                      {purpose === 'shipment'
                        ? 'I checked this shipment and its original order against the source'
                        : 'I checked this purchase and the exact amounts against the original source'}
                    </label>
                  </>
                )}
              </div>
            </div>
            {!terminal && (
              <div className="purchase-review-actions">
                <button
                  className="pm-btn is-primary"
                  type="button"
                  disabled={
                    busy ||
                    !checked ||
                    (financial && document.document_type === 'statement' && !paymentChecked)
                  }
                  onClick={() => void decide('confirm')}
                >
                  {purpose === 'order_confirmation'
                    ? 'Record order commitment'
                    : purpose === 'shipment'
                      ? 'Link shipment evidence'
                      : purpose === 'cancellation'
                        ? 'Record cancellation evidence'
                        : document.document_type === 'credit_note'
                          ? 'Record supplier credit'
                          : document.document_type === 'statement'
                            ? 'Record payment evidence'
                            : 'Confirm purchase'}
                </button>
                <button
                  className="pm-btn"
                  type="button"
                  disabled={busy}
                  onClick={() => void decide('save')}
                >
                  Save for later
                </button>
                <button
                  className="pm-btn is-danger"
                  type="button"
                  disabled={busy}
                  onClick={() => void decide('reject')}
                >
                  Reject document
                </button>
              </div>
            )}
            {!terminal && noChanges && candidates.success && candidates.data.length > 0 && (
              <section aria-label="Possible duplicate purchases">
                <h3>Possible duplicate</h3>
                {candidates.data.map((candidate) => (
                  <div key={candidate.claimId} className="purchase-review-line">
                    <p>
                      {candidate.identity.supplier} ·{' '}
                      {candidate.identity.reference ?? 'No reference'} ·{' '}
                      {candidate.identity.businessDate} · {candidate.identity.currency}{' '}
                      {exactAmount(candidate.identity.grossMinor, candidate.identity.exponent)}
                    </p>
                    <button
                      className="pm-btn"
                      type="button"
                      disabled={busy}
                      onClick={() => void decide('confirm', false, candidate.claimId)}
                    >
                      {purpose === 'order_confirmation'
                        ? 'Link to this order'
                        : financial
                          ? 'Link to this financial record'
                          : 'Link to this purchase'}
                    </button>
                  </div>
                ))}
                <button
                  className="pm-btn"
                  type="button"
                  disabled={busy}
                  onClick={() => void decide('confirm', true)}
                >
                  {purpose === 'order_confirmation'
                    ? 'This is a separate order'
                    : financial
                      ? 'This is a separate financial record'
                      : 'This is a separate purchase'}
                </button>
              </section>
            )}
            {terminal && context.draft.personalization && (
              <section aria-label="Purchase recommendation permission">
                <label className="purchase-review-check">
                  <input
                    type="checkbox"
                    checked={context.draft.personalization.enabled}
                    disabled={
                      busy ||
                      (!context.draft.personalization.enabled &&
                        !context.draft.personalization.available)
                    }
                    onChange={(event) => {
                      const enabled = event.target.checked;
                      void run(async () => {
                        const input: ReviewRequest = {
                          action: 'personalization',
                          requestId: crypto.randomUUID(),
                          id: context.draft.id,
                          enabled,
                          expectedEnabled: context.draft.personalization!.enabled,
                        };
                        if (
                          pending.current?.action !== 'personalization' ||
                          pending.current.id !== input.id ||
                          pending.current.enabled !== input.enabled ||
                          pending.current.expectedEnabled !== input.expectedEnabled
                        )
                          pending.current = input;
                        const saved = await api.write(pending.current);
                        pending.current = null;
                        accept({ ...context, draft: saved });
                        setStatus(
                          saved.personalization?.enabled
                            ? 'Recommendation permission saved.'
                            : 'Recommendation permission withdrawn. Financial records are preserved.',
                        );
                      });
                    }}
                  />
                  Use this evidence for my organization’s purchase suggestions
                </label>
                <p>
                  Only verified purchases with exact products can appear in Buy Again. Unknown
                  buyers stay labelled as team purchases. This does not authorize orders or sharing
                  with other businesses.
                </p>
                {!context.draft.personalization.available && (
                  <p>
                    Current source permissions do not allow recommendation use. You can still
                    withdraw a previous choice.
                  </p>
                )}
              </section>
            )}
            {terminal &&
              purpose === 'financial_document' &&
              !financial &&
              context.draft.state !== 'rejected' && (
                <button className="pm-btn" type="button" onClick={() => onReceive(document)}>
                  Receive items separately
                </button>
              )}
          </>
        )
      )}
      <button className="pm-btn" type="button" onClick={onCancel}>
        Close review
      </button>
    </div>
  );
}
