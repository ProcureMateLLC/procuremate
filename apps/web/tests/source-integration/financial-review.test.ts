import { createHash, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database, InvoiceDocumentV2, Json } from '@procuremate/shared-types';
import { z } from 'zod';
import { completeInvoiceSource } from '@/tests/fixtures/invoice-documents';
import { normalizeInvoiceDocument } from '@/lib/invoices/invoice-document';
import { reconcileInvoice } from '@/lib/claude/invoice-reconcile';
import {
  reviewContextSchema,
  reviewDraftSchema,
  type ReviewChoice,
  type ReviewRequest,
  type ReviewPurpose,
} from '@/lib/invoices/purchase-review';
import { financialTargetsSchema } from '@/lib/invoices/purchase-review-financial';
import { loadPurchaseReview } from '@/lib/invoices/purchase-review-load';
import { buildReviewPosting, validateShipmentReview } from '@/lib/invoices/purchase-review-posting';
import { loadPurchaseReconciliation } from '@/lib/purchasing/purchase-confirmation-load';
import { purchaseConfirmationSchema } from '@/lib/purchasing/purchase-confirmation';
import { confirmRetainedPurchaseFile, retainPurchaseFile } from '@/lib/sources/purchase-files';
import { loadSourceHealth } from '@/lib/sources/processing';

const url = process.env.SOURCE_TEST_URL;
const anon = process.env.SOURCE_TEST_ANON_KEY;
const key = process.env.SOURCE_TEST_SERVICE_KEY;
if (
  !url ||
  !anon ||
  !key ||
  process.env.SOURCE_TEST_OWNED !== 'true' ||
  new URL(url).protocol !== 'http:' ||
  !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)
)
  throw Error('Owned disposable Supabase required; no remote fallback');
const service = createClient<Database>(url, key, {
  auth: { persistSession: false, autoRefreshToken: false },
});
async function operator() {
  const email = `financial-${randomUUID()}@example.test`,
    password = `Local-${randomUUID()}!`;
  const created = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error || !created.data.user) throw Error('Local Auth fixture creation failed');
  const org = await service
    .from('organizations')
    .insert({ name: 'Financial review fixture', vertical: 'other' })
    .select('id')
    .single();
  if (org.error) throw org.error;
  const member = await service.from('users').upsert({
    id: created.data.user.id,
    organization_id: org.data.id,
    email,
    name: 'Fixture owner',
    role: 'owner',
  });
  if (member.error) throw member.error;
  const sb = createClient<Database>(url!, anon!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const login = await sb.auth.signInWithPassword({ email, password });
  if (login.error) throw login.error;
  return { sb, org: org.data.id, user: created.data.user.id };
}
let a: Awaited<ReturnType<typeof operator>>, b: Awaited<ReturnType<typeof operator>>;
beforeAll(async () => {
  a = await operator();
  b = await operator();
});

async function draft(
  kind: InvoiceDocumentV2['document_type'],
  amount: string | null,
  reference: string,
) {
  const id = randomUUID();
  const source = completeInvoiceSource();
  source.document_type = kind;
  source.invoice_number = reference;
  source.amounts = { subtotal: amount, gross: amount, paid_amount: null, balance_due: null };
  source.lines = [{ ...source.lines[0]!, amount, quantity: null, unit_price: null }];
  if (amount === null) {
    source.invoice_date = null;
    source.currency = null;
  }
  const normalized = normalizeInvoiceDocument(source);
  const document = { ...normalized, trust: reconcileInvoice(normalized) };
  const path = `org/${a.org}/financial-${id}.pdf`,
    bytes = Buffer.from(`%PDF-synthetic-local-source-${id}`);
  const uploaded = await a.sb.storage
    .from('invoices')
    .upload(path, bytes, { contentType: 'application/pdf' });
  expect(uploaded.error).toBeNull();
  const saved = await a.sb.rpc('write_invoice_capture_v1', {
    p_input: z.json().parse({
      action: 'create',
      id,
      requestId: randomUUID(),
      revision: 0,
      sourcePath: path,
      sourceHash: createHash('sha256').update(bytes).digest('hex'),
      document,
    }),
  });
  expect(saved.error).toBeNull();
  return reviewDraftSchema.parse(saved.data);
}
async function command(
  id: string,
  original?: string,
  linkClaimId: string | null = null,
  orderAmount?: string,
  refundAllocations?: ReviewChoice['refundAllocations'],
  purpose?: ReviewPurpose,
  refundUnallocatedAmount?: string,
) {
  const loaded = await loadPurchaseReview(a.sb, { id });
  if (!loaded.ok) throw Error('Actual capture load failed');
  const context = reviewContextSchema.parse(loaded.data);
  const input: Extract<ReviewRequest, { action: 'confirm' }> = {
    action: 'confirm',
    id,
    requestId: randomUUID(),
    revision: context.draft.revision,
    document: context.draft.document,
    choices: [
      {
        lineId: '1',
        inventoryItemId: null,
        numerator: '',
        denominator: '',
        financialEventId: original ?? null,
        ...(orderAmount === undefined ? {} : { orderAmount }),
        ...(refundAllocations === undefined ? {} : { refundAllocations }),
        ...(refundUnallocatedAmount === undefined ? {} : { refundUnallocatedAmount }),
      },
    ],
    checkedSource: true,
    paymentEvidenceChecked: context.draft.document.document_type === 'statement',
    distinctPurchase: false,
    linkClaimId,
    ...(purpose === undefined ? {} : { purpose }),
  };
  const read = original
    ? await a.sb.rpc('load_purchase_review_targets_v1', { p_review: id, p_ids: [original] })
    : null;
  if (read?.error) throw read.error;
  const targets = read ? financialTargetsSchema.parse(read.data).targets : [];
  if (purpose === 'shipment') validateShipmentReview(context, input, targets);
  const { distinctPurchase: _distinct, ...review } = input;
  return z.json().parse({
    ...review,
    sourceHash: context.draft.sourceHash,
    ...(purpose === 'shipment'
      ? {}
      : { confirmation: buildReviewPosting(context, input, targets) }),
  });
}
async function post(sb: SupabaseClient<Database>, input: Json) {
  const saved = await sb.rpc('write_invoice_capture_v1', { p_input: input });
  expect(saved.error).toBeNull();
  return reviewDraftSchema.parse(saved.data);
}
function receipt(saved: ReturnType<typeof reviewDraftSchema.parse>) {
  return z
    .object({
      purchase: z.object({ claimId: z.uuid(), events: z.array(z.object({ eventId: z.uuid() })) }),
    })
    .parse(saved.result).purchase;
}
describe('native financial review with real Auth, Storage, SQL and reconciliation', () => {
  it('restores private retained bytes without changing evidence or replaying a financial effect', async () => {
    a = await operator();
    const created = await draft('invoice', '12.34', 'RESTORE-EVIDENCE');
    const input = await command(created.id);
    const confirmed = await post(a.sb, input);
    const source = a.sb.storage.from('invoices');
    const backup = await source.download(created.sourcePath);
    expect(backup.error).toBeNull();
    const bytes = Buffer.from(await backup.data!.arrayBuffer());
    const hash = (value: Buffer) => createHash('sha256').update(value).digest('hex');
    expect(hash(bytes)).toBe(created.sourceHash);
    expect((await b.sb.storage.from('invoices').download(created.sourcePath)).error).not.toBeNull();
    expect((await loadPurchaseReview(b.sb, { id: created.id })).ok).toBe(false);

    // Only this test's freshly created synthetic object is removed. Facts stay intact.
    expect((await service.storage.from('invoices').remove([created.sourcePath])).error).toBeNull();
    expect((await source.download(created.sourcePath)).error).not.toBeNull();
    const retained = await loadPurchaseReview(a.sb, { id: created.id });
    if (!retained.ok) throw Error('Expected retained evidence during object loss');
    expect(reviewContextSchema.parse(retained.data).draft).toMatchObject({
      state: 'confirmed',
      sourceHash: created.sourceHash,
      sourcePath: created.sourcePath,
      result: confirmed.result,
    });
    const damaged = Buffer.from(bytes);
    damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
    expect(hash(damaged)).not.toBe(created.sourceHash);
    expect(
      (await source.upload(created.sourcePath, bytes, { contentType: 'application/pdf' })).error,
    ).toBeNull();
    const restored = await source.download(created.sourcePath);
    expect(restored.error).toBeNull();
    expect(Buffer.from(await restored.data!.arrayBuffer())).toEqual(bytes);
    expect((await b.sb.storage.from('invoices').download(created.sourcePath)).error).not.toBeNull();
    const replays = await Promise.all(Array.from({ length: 4 }, () => post(a.sb, input)));
    for (const replay of replays) expect(replay).toEqual(confirmed);
    const facts = await a.sb
      .from('spend_events')
      .select('measure_kind,amount_minor,business_date')
      .eq('organization_id', a.org);
    expect(facts.error).toBeNull();
    expect(facts.data).toEqual([
      {
        measure_kind: 'verified_purchase',
        amount_minor: 1234,
        business_date: created.document.invoice_date,
      },
    ]);
    expect(
      (await a.sb.from('inventory_changes').select('id').eq('organization_id', a.org)).data,
    ).toEqual([]);
    expect(await loadPurchaseReconciliation(a.sb, receipt(confirmed).claimId)).toMatchObject({
      purchasedMinor: '1234',
      // This aggregate counts recorded allocations; no payment fact or paid status was created.
      paidMinor: '0',
    });
  });
  it('persists explicit purpose consent under competing Auth requests without replaying a withdrawn grant', async () => {
    a = await operator();
    const created = await draft('invoice', '24.00', 'REPEAT-PERMISSION');
    await post(a.sb, await command(created.id));
    const before = await a.sb.rpc('load_invoice_capture_v2', { p_id: created.id });
    expect(before.error).toBeNull();
    expect(before.data).toMatchObject({
      draft: { personalization: { enabled: false, available: true } },
    });
    const grant = {
      p_review: created.id,
      p_enabled: true,
      p_expected: false,
      p_request: randomUUID(),
    };
    const results = await Promise.all(
      Array.from({ length: 4 }, () => a.sb.rpc('set_purchase_review_personalization_v1', grant)),
    );
    for (const result of results) {
      expect(result.error).toBeNull();
      expect(result.data).toMatchObject({ personalization: { enabled: true } });
    }
    const audits = await a.sb
      .from('audit_log')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', a.org)
      .eq('target_type', 'purchase_personalization');
    expect(audits.error).toBeNull();
    expect(audits.count).toBe(1);
    expect(
      (
        await b.sb.rpc('set_purchase_review_personalization_v1', {
          ...grant,
          p_enabled: false,
          p_expected: true,
        })
      ).error?.code,
    ).toBe('42501');
    expect((await service.rpc('set_purchase_review_personalization_v1', grant)).error?.code).toBe(
      '42501',
    );
    expect(
      (
        await a.sb.rpc('set_purchase_review_personalization_v1', {
          ...grant,
          p_enabled: false,
          p_expected: true,
        })
      ).error?.code,
    ).toBe('23505');
    const withdrawn = await a.sb.rpc('set_purchase_review_personalization_v1', {
      ...grant,
      p_request: randomUUID(),
      p_enabled: false,
      p_expected: true,
    });
    expect(withdrawn.error).toBeNull();
    expect(withdrawn.data).toMatchObject({ personalization: { enabled: false } });
    const late = await a.sb.rpc('set_purchase_review_personalization_v1', grant);
    expect(late.error).toBeNull();
    expect(late.data).toMatchObject({ personalization: { enabled: false } });
    const facts = await a.sb
      .from('purchase_facts_v1')
      .select('id,amount_minor,measure_kind')
      .eq('organization_id', a.org);
    expect(facts.error).toBeNull();
    expect(facts.data).toEqual([
      expect.objectContaining({ amount_minor: '2400', measure_kind: 'verified_purchase' }),
    ]);
    const stock = await a.sb
      .from('inventory_changes')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', a.org);
    expect(stock.error).toBeNull();
    expect(stock.count).toBe(0);
  });

  it('links an amountless shipment once under competing Auth requests and never posts a financial or stock effect', async () => {
    a = await operator();
    const order = await draft('unknown', '150.00', 'SHIP-ORDER');
    const original = receipt(
      await post(
        a.sb,
        await command(order.id, undefined, null, undefined, undefined, 'order_confirmation'),
      ),
    );
    const shipment = await draft('unknown', null, 'SHIP-1');
    const input = await command(
      shipment.id,
      original.events[0]!.eventId,
      null,
      undefined,
      undefined,
      'shipment',
    );
    expect((await service.rpc('write_invoice_capture_v2', { p_input: input })).error?.code).toBe(
      '42501',
    );
    expect((await b.sb.rpc('write_invoice_capture_v2', { p_input: input })).error?.code).toBe(
      '42501',
    );
    const results = await Promise.all(
      Array.from({ length: 4 }, () => a.sb.rpc('write_invoice_capture_v2', { p_input: input })),
    );
    for (const result of results) {
      expect(result.error).toBeNull();
      expect(result.data).toEqual(results[0]!.data);
    }
    const linked = reviewDraftSchema.parse(results[0]!.data);
    expect(linked).toMatchObject({
      state: 'linked',
      revision: 2,
      document: { invoice_date: null, currency: null, amounts: { gross: null } },
      result: {
        kind: 'shipment_evidence',
        orderEvents: [
          { lineId: '1', eventId: original.events[0]!.eventId, claimId: original.claimId },
        ],
      },
    });
    const loaded = await loadPurchaseReview(a.sb, { id: shipment.id });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) throw Error('Linked source must reopen');
    const context = reviewContextSchema.parse(loaded.data);
    expect(context.draft.choices).toEqual(linked.choices);
    expect(context.financialTargets?.map((target) => target.id)).toEqual([
      original.events[0]!.eventId,
    ]);
    expect(
      (
        await service
          .from('spend_events')
          .select('measure_kind,amount_minor')
          .eq('organization_id', a.org)
      ).data,
    ).toEqual([{ measure_kind: 'order_commitment', amount_minor: 15000 }]);
    expect((await service.from('invoices').select('id').eq('id', shipment.id)).data).toEqual([]);
    expect(
      (await service.from('inventory_changes').select('id').eq('organization_id', a.org)).data,
    ).toEqual([]);
    const writes = await service
      .from('invoice_capture_write_receipts')
      .select('request_id')
      .eq('review_id', shipment.id);
    expect(writes.error?.code).toBe('42501'); // durable receipts stay private even to worker credentials
  });
  it('serializes competing cancellation confirmations and keeps purchases, cash and stock separate', async () => {
    a = await operator();
    const order = await draft('unknown', '150.00', 'CANCEL-ORDER');
    const original = receipt(
      await post(
        a.sb,
        await command(order.id, undefined, null, undefined, undefined, 'order_confirmation'),
      ),
    );
    const originalId = original.events[0]!.eventId;
    await post(
      a.sb,
      await command(
        (await draft('invoice', '100.00', 'CANCEL-BILL')).id,
        originalId,
        null,
        '100.00',
      ),
    );
    const cancellation = await draft('unknown', '-20.00', 'CANCEL-1');
    const input = await command(
      cancellation.id,
      originalId,
      null,
      undefined,
      undefined,
      'cancellation',
    );
    for (const client of [b.sb, service])
      expect((await client.rpc('write_invoice_capture_v2', { p_input: input })).error?.code).toBe(
        '42501',
      );
    const first = await a.sb.rpc('write_invoice_capture_v2', { p_input: input });
    expect(first.error).toBeNull();
    expect(reviewDraftSchema.parse(first.data)).toMatchObject({
      state: 'confirmed',
      purpose: 'cancellation',
    });
    expect((await a.sb.rpc('write_invoice_capture_v2', { p_input: input })).data).toEqual(
      first.data,
    );
    const racing = await Promise.all(
      ['CANCEL-RACE-A', 'CANCEL-RACE-B'].map(async (reference) => {
        const next = await draft('unknown', '-20.00', reference);
        const payload = z
          .record(z.string(), z.json())
          .parse(await command(next.id, originalId, null, undefined, undefined, 'cancellation'));
        const confirmation = purchaseConfirmationSchema.parse(payload.confirmation);
        if (confirmation.action !== 'post') throw Error('Expected cancellation command');
        // Explicitly distinct synthetic supplier notices; real SQL must still serialize their balance.
        confirmation.distinctPurchase = true;
        return { id: next.id, payload: z.json().parse({ ...payload, confirmation }) };
      }),
    );
    const results = await Promise.all(
      racing.map(({ payload }) => a.sb.rpc('write_invoice_capture_v2', { p_input: payload })),
    );
    expect(results.filter((r) => !r.error)).toHaveLength(1);
    expect(results.filter((r) => r.error).map((r) => r.error)).toEqual([
      expect.objectContaining({
        code: '22023',
        message: 'invalid: Cancellation exceeds remaining order commitment',
      }),
    ]);
    const winner = results.findIndex((r) => !r.error),
      loser = 1 - winner;
    expect(
      (await a.sb.rpc('write_invoice_capture_v2', { p_input: racing[winner]!.payload })).data,
    ).toEqual(results[winner]!.data);
    const failed = await loadPurchaseReview(a.sb, { id: racing[loser]!.id });
    if (!failed.ok) throw Error('Expected pending cancelled review');
    expect(reviewContextSchema.parse(failed.data).draft.state).toBe('pending');
    const facts = await a.sb
      .from('spend_events')
      .select('measure_kind,amount_minor')
      .eq('organization_id', a.org);
    expect(facts.error).toBeNull();
    expect(facts.data).toHaveLength(4);
    expect(
      facts
        .data!.filter((f) => f.measure_kind === 'order_commitment')
        .reduce((sum, f) => sum + Number(f.amount_minor), 0),
    ).toBe(11000);
    expect(facts.data!.filter((f) => f.measure_kind === 'verified_purchase')).toEqual([
      { measure_kind: 'verified_purchase', amount_minor: 10000 },
    ]);
    expect(
      (await a.sb.from('inventory_changes').select('id').eq('organization_id', a.org)).data,
    ).toEqual([]);
    expect(
      (
        await a.sb
          .from('invoices')
          .select('id')
          .eq('organization_id', a.org)
          .not('paid_at', 'is', null)
      ).data,
    ).toEqual([]);
    expect(await loadPurchaseReconciliation(a.sb, original.claimId)).toMatchObject({
      purchasedMinor: '10000',
      committedMinor: '11000',
      paidMinor: '0',
    });
  });
  it('persists mixed unallocated refunds and serializes competing claims on the remaining cash', async () => {
    a = await operator();
    const bought = receipt(
      await post(a.sb, await command((await draft('invoice', '200.00', 'PARTIAL-BILL')).id)),
    );
    const purchaseId = bought.events[0]!.eventId;
    const payment = await draft('statement', '120.00', 'PARTIAL-PAYMENT');
    // A partial allocation is legitimate upstream evidence, not a fake internal service.
    const source = z.record(z.string(), z.json()).parse(await command(payment.id, purchaseId));
    const confirmation = purchaseConfirmationSchema.parse(source.confirmation);
    if (confirmation.action !== 'post') throw Error('Expected payment');
    confirmation.links = [{ sourceLineId: '1', targetEventId: purchaseId, amountMinor: '7000' }];
    const paid = receipt(await post(a.sb, z.json().parse({ ...source, confirmation })));
    const paymentId = paid.events[0]!.eventId;
    const refund = await draft('statement', '-20.00', 'PARTIAL-REFUND');
    const choices = [
      {
        lineId: '1',
        inventoryItemId: null,
        numerator: '',
        denominator: '',
        financialEventId: paymentId,
        refundAllocations: [{ targetEventId: purchaseId, amount: '12.34' }],
        refundUnallocatedAmount: '7.66',
      },
    ];
    const saved = await a.sb.rpc('write_invoice_capture_v2', {
      p_input: z.json().parse({
        action: 'save',
        id: refund.id,
        requestId: randomUUID(),
        revision: refund.revision,
        document: refund.document,
        choices,
        checkedSource: true,
        paymentEvidenceChecked: true,
      }),
    });
    expect(saved.error).toBeNull();
    const loaded = await loadPurchaseReview(a.sb, { id: refund.id });
    if (!loaded.ok) throw Error('Actual saved review unavailable');
    expect(reviewContextSchema.parse(loaded.data).draft.choices).toEqual(choices);
    const input = await command(
      refund.id,
      paymentId,
      null,
      undefined,
      choices[0]!.refundAllocations,
      undefined,
      '7.66',
    );
    for (const client of [b.sb, service])
      expect((await client.rpc('write_invoice_capture_v2', { p_input: input })).error?.code).toBe(
        '42501',
      );
    const results = await Promise.all(
      Array.from({ length: 4 }, () => a.sb.rpc('write_invoice_capture_v2', { p_input: input })),
    );
    for (const result of results) {
      expect(result.error).toBeNull();
      expect(result.data).toEqual(results[0]!.data);
    }
    expect(await loadPurchaseReconciliation(a.sb, bought.claimId)).toMatchObject({
      purchasedMinor: '20000',
      paidMinor: '5766',
    });
    const racing = await Promise.all(
      ['PARTIAL-RACE-A', 'PARTIAL-RACE-B'].map(async (reference) => {
        const next = await draft('statement', '-30.00', reference);
        const payload = z
          .record(z.string(), z.json())
          .parse(await command(next.id, paymentId, null, undefined, [], undefined, '30.00'));
        const confirmed = purchaseConfirmationSchema.parse(payload.confirmation);
        if (confirmed.action !== 'post') throw Error('Expected refund');
        confirmed.distinctPurchase = true;
        return { id: next.id, payload: z.json().parse({ ...payload, confirmation: confirmed }) };
      }),
    );
    const races = await Promise.all(
      racing.map(({ payload }) => a.sb.rpc('write_invoice_capture_v2', { p_input: payload })),
    );
    expect(races.filter((r) => !r.error)).toHaveLength(1);
    expect(races.filter((r) => r.error).map((r) => r.error)).toEqual([
      expect.objectContaining({
        code: '22023',
        message:
          'invalid: Refund exceeds remaining unallocated payment; allocate the matching purchases explicitly',
      }),
    ]);
    const loser = races.findIndex((r) => r.error);
    const pending = await loadPurchaseReview(a.sb, { id: racing[loser]!.id });
    if (!pending.ok) throw Error('Failed review unavailable');
    expect(reviewContextSchema.parse(pending.data).draft.state).toBe('pending');
    const facts = await a.sb
      .from('spend_events')
      .select('measure_kind,amount_minor')
      .eq('organization_id', a.org);
    expect(facts.error).toBeNull();
    expect(facts.data).toHaveLength(4);
    expect(
      facts
        .data!.filter((f) => ['cash_settlement', 'cash_refund'].includes(f.measure_kind ?? ''))
        .reduce((n, f) => n + Number(f.amount_minor), 0),
    ).toBe(7000);
    expect(await loadPurchaseReconciliation(a.sb, bought.claimId)).toMatchObject({
      purchasedMinor: '20000',
      paidMinor: '5766',
    });
    expect(
      (await a.sb.from('inventory_changes').select('id').eq('organization_id', a.org)).data,
    ).toEqual([]);
    const winner = races.findIndex((r) => !r.error);
    expect(
      (await a.sb.rpc('write_invoice_capture_v2', { p_input: racing[winner]!.payload })).data,
    ).toEqual(races[winner]!.data);
  });
  it('persists explicit split refunds with real authorization, per-purchase bounds and replay', async () => {
    a = await operator();
    const first = receipt(
      await post(a.sb, await command((await draft('invoice', '100.00', 'SPLIT-A')).id)),
    );
    const second = receipt(
      await post(a.sb, await command((await draft('invoice', '50.00', 'SPLIT-B')).id)),
    );
    const firstId = first.events[0]!.eventId,
      secondId = second.events[0]!.eventId;
    const payment = await draft('statement', '90.00', 'SPLIT-PAYMENT');
    const source = z.record(z.string(), z.json()).parse(await command(payment.id, firstId));
    const confirmation = purchaseConfirmationSchema.parse(source.confirmation);
    if (confirmation.action !== 'post') throw Error('Expected payment command');
    // Synthetic upstream split evidence; the existing protected transaction is real.
    confirmation.links = [
      { sourceLineId: '1', targetEventId: firstId, amountMinor: '5000' },
      { sourceLineId: '1', targetEventId: secondId, amountMinor: '4000' },
    ];
    const paid = receipt(await post(a.sb, z.json().parse({ ...source, confirmation })));
    const refund = await draft('statement', '-20.00', 'SPLIT-REFUND');
    const refundAllocations = [
      { targetEventId: firstId, amount: '12.34' },
      { targetEventId: secondId, amount: '7.66' },
    ];
    const save = z.json().parse({
      action: 'save',
      id: refund.id,
      requestId: randomUUID(),
      revision: refund.revision,
      document: refund.document,
      checkedSource: true,
      paymentEvidenceChecked: true,
      choices: [
        {
          lineId: '1',
          inventoryItemId: null,
          numerator: '',
          denominator: '',
          financialEventId: paid.events[0]!.eventId,
          refundAllocations,
        },
      ],
    });
    const saved = await a.sb.rpc('write_invoice_capture_v2', { p_input: save });
    expect(saved.error).toBeNull();
    const reloaded = await loadPurchaseReview(a.sb, { id: refund.id });
    if (!reloaded.ok) throw Error('Expected saved review');
    expect(reviewContextSchema.parse(reloaded.data).draft.choices[0]?.refundAllocations).toEqual(
      refundAllocations,
    );
    const query = {
      id: refund.id,
      targetKind: 'verified_purchase',
      targetIds: [firstId, secondId].join(','),
    };
    const originals = await loadPurchaseReview(a.sb, query);
    if (!originals.ok) throw Error('Expected original purchases');
    expect(
      financialTargetsSchema
        .parse(originals.data)
        .targets.map((t) => t.reference)
        .sort(),
    ).toEqual(['SPLIT-A', 'SPLIT-B']);
    for (const client of [b.sb, service])
      expect((await loadPurchaseReview(client, query)).ok).toBe(false);
    const input = await command(
      refund.id,
      paid.events[0]!.eventId,
      null,
      undefined,
      refundAllocations,
    );
    for (const client of [b.sb, service])
      expect((await client.rpc('write_invoice_capture_v2', { p_input: input })).error?.code).toBe(
        '42501',
      );
    const attempts = await Promise.all(
      Array.from({ length: 4 }, () => a.sb.rpc('write_invoice_capture_v2', { p_input: input })),
    );
    for (const result of attempts) {
      expect(result.error).toBeNull();
      expect(result.data).toEqual(attempts[0]!.data);
    }
    expect((await a.sb.rpc('write_invoice_capture_v2', { p_input: input })).data).toEqual(
      attempts[0]!.data,
    );
    // This existing snapshot includes the whole connected payment/purchase group.
    for (const claim of [first.claimId, second.claimId])
      expect(await loadPurchaseReconciliation(a.sb, claim)).toMatchObject({
        purchasedMinor: '15000',
        paidMinor: '7000',
      });
    const links = await a.sb
      .from('spend_evidence_allocations')
      .select('related_event_id,amount_minor')
      .eq('organization_id', a.org)
      .eq('allocation_basis', 'financial_fact');
    expect(links.error).toBeNull();
    expect(links.data).toHaveLength(4);
    expect(links.data).toEqual(
      expect.arrayContaining([
        { related_event_id: firstId, amount_minor: 5000 },
        { related_event_id: secondId, amount_minor: 4000 },
        { related_event_id: firstId, amount_minor: -1234 },
        { related_event_id: secondId, amount_minor: -766 },
      ]),
    );
    const excess = await draft('statement', '-40.00', 'SPLIT-EXCESS');
    const tooMuch = await command(excess.id, paid.events[0]!.eventId, null, undefined, [
      { targetEventId: firstId, amount: '40.00' },
    ]);
    // Total cash is still sufficient, but this purchase has only 37.66 left to refund.
    expect((await a.sb.rpc('write_invoice_capture_v2', { p_input: tooMuch })).error).toMatchObject({
      code: '22023',
      message: 'invalid: Refund exceeds allocated original payment',
    });
    const held = await loadPurchaseReview(a.sb, { id: excess.id });
    if (!held.ok) throw Error('Expected held review');
    expect(reviewContextSchema.parse(held.data).draft.state).toBe('pending');
    const wrong = z.record(z.string(), z.json()).parse(tooMuch);
    const tampered = purchaseConfirmationSchema.parse(wrong.confirmation);
    if (tampered.action !== 'post') throw Error('Expected refund command');
    tampered.links = [
      { sourceLineId: '1', targetEventId: paid.events[0]!.eventId, amountMinor: '-4000' },
    ];
    expect(
      (
        await a.sb.rpc('write_invoice_capture_v2', {
          p_input: z.json().parse({ ...wrong, confirmation: tampered }),
        })
      ).error?.code,
    ).toBe('22023');
    const facts = await a.sb
      .from('purchase_facts_v1')
      .select('measure_kind,amount_minor')
      .eq('organization_id', a.org);
    expect(facts.error).toBeNull();
    expect(facts.data).toHaveLength(4);
    expect(facts.data).toEqual(
      expect.arrayContaining([{ measure_kind: 'cash_refund', amount_minor: '-2000' }]),
    );
    expect(
      (await a.sb.from('inventory_changes').select('id').eq('organization_id', a.org)).data,
    ).toEqual([]);
  });
  it('refunds an actually imported unallocated payment once and rejects competing excess refunds atomically', async () => {
    a = await operator();
    const scope = { organizationId: a.org, userId: a.user };
    const file = await retainPurchaseFile(a.sb, service, scope, {
      format: 'json',
      namespace: `refund-${randomUUID()}`,
      sourceRights: true,
      ownPersonalization: false,
      content: JSON.stringify([
        {
          id: 'payment',
          kind: 'payment',
          date: '2025-02-28',
          supplier: completeInvoiceSource().vendor_name,
          currency: 'USD',
          exponent: '2',
          amountMinor: '7000',
          reference: 'UNALLOCATED-PAYMENT',
        },
      ]),
      mapping: {
        id: 'id',
        kind: 'kind',
        date: 'date',
        supplier: 'supplier',
        currency: 'currency',
        exponent: 'exponent',
        amountMinor: 'amountMinor',
        reference: 'reference',
        description: null,
        category: null,
        relatedRecordId: null,
      },
    });
    const stagedHealth = (await loadSourceHealth(a.sb)).find((s) => s.id === file.connectionId);
    expect(stagedHealth).toMatchObject({ pending: 0, review: 1, failed: 0 });
    expect(stagedHealth?.timing?.oldestReviewAt).toEqual(expect.any(String));
    expect(stagedHealth?.timing?.unmeasuredReview).toBe(0);
    expect(stagedHealth?.timing?.latestCompletedAt).toBeNull();
    expect((await loadSourceHealth(b.sb)).some((s) => s.id === file.connectionId)).toBe(false);
    expect((await service.rpc('source_health_v2')).error?.code).toBe('42501');
    const posted = await confirmRetainedPurchaseFile(a.sb, scope, file.fileId, {
      expectedHash: file.hash,
      reviewed: true,
      decisions: [],
    });
    expect(posted.state).toBe('complete');
    const completedHealth = (await loadSourceHealth(a.sb)).find((s) => s.id === file.connectionId);
    expect(completedHealth).toMatchObject({ pending: 0, review: 0, failed: 0 });
    expect(completedHealth?.timing?.latestCompletedAt).toEqual(expect.any(String));
    expect(completedHealth?.timing?.intakeToReadyMs).toBeGreaterThanOrEqual(0);
    expect(completedHealth?.timing?.reviewToCompleteMs).toBeGreaterThan(0);
    expect(
      await confirmRetainedPurchaseFile(a.sb, scope, file.fileId, {
        expectedHash: file.hash,
        reviewed: true,
        decisions: [],
      }),
    ).toEqual(posted);
    const replayHealth = (await loadSourceHealth(a.sb)).find((s) => s.id === file.connectionId);
    expect(replayHealth?.timing?.latestCompletedAt).toBe(
      completedHealth?.timing?.latestCompletedAt,
    );
    expect(replayHealth?.timing?.reviewToCompleteMs).toBe(
      completedHealth?.timing?.reviewToCompleteMs,
    );
    const payment = posted.receipts[0]!.receipt.purchase!;
    const paymentId = payment.events[0]!.eventId;
    const first = await draft('statement', '-20.00', 'UNALLOCATED-REFUND');
    const input = await command(first.id, paymentId);
    for (const client of [b.sb, service])
      expect((await client.rpc('write_invoice_capture_v1', { p_input: input })).error?.code).toBe(
        '42501',
      );
    const attempts = await Promise.all(Array.from({ length: 4 }, () => post(a.sb, input)));
    attempts.forEach((saved) => expect(saved).toEqual(attempts[0]));
    // A lost HTTP response retries the actual committed receipt, not a second refund.
    expect(await post(a.sb, input)).toEqual(attempts[0]);
    const refunded = receipt(attempts[0]!);
    const copy = await draft('statement', '-20.00', 'UNALLOCATED-REFUND');
    expect((await post(a.sb, await command(copy.id, paymentId))).state).toBe('needs_review');
    expect((await post(a.sb, await command(copy.id, paymentId, refunded.claimId))).state).toBe(
      'linked',
    );
    const competingDrafts = await Promise.all([
      draft('statement', '-40.00', 'REFUND-A'),
      draft('statement', '-40.00', 'REFUND-B'),
    ]);
    const commands = await Promise.all(
      competingDrafts.map(async (d) => {
        const input = z.record(z.string(), z.json()).parse(await command(d.id, paymentId));
        const c = purchaseConfirmationSchema.parse(input.confirmation);
        if (c.action !== 'post') throw Error('Expected refund');
        c.distinctPurchase = true;
        return z.json().parse({ ...input, confirmation: c });
      }),
    );
    const competing = await Promise.all(
      commands.map((p_input) => a.sb.rpc('write_invoice_capture_v1', { p_input })),
    );
    expect(competing.filter((r) => !r.error)).toHaveLength(1);
    expect(competing.find((r) => r.error)?.error).toMatchObject({
      code: '22023',
      message: 'Cash refunds exceed the original payment',
    });
    const loserIndex = competing.findIndex((r) => r.error);
    const losingReview = await loadPurchaseReview(a.sb, { id: competingDrafts[loserIndex]!.id });
    if (!losingReview.ok) throw Error('Expected pending review');
    expect(reviewContextSchema.parse(losingReview.data).draft.state).toBe('pending');
    const facts = await a.sb
      .from('purchase_facts_v1')
      .select('measure_kind,amount_minor,original_event_id')
      .eq('organization_id', a.org);
    expect(facts.error).toBeNull();
    expect(facts.data).toHaveLength(3);
    expect(facts.data).toEqual(
      expect.arrayContaining([
        { measure_kind: 'cash_settlement', amount_minor: '7000', original_event_id: null },
        { measure_kind: 'cash_refund', amount_minor: '-2000', original_event_id: paymentId },
        { measure_kind: 'cash_refund', amount_minor: '-4000', original_event_id: paymentId },
      ]),
    );
    const allocations = await a.sb
      .from('spend_evidence_allocations')
      .select('id')
      .eq('organization_id', a.org)
      .eq('allocation_basis', 'financial_fact');
    expect(allocations.error).toBeNull();
    expect(allocations.data).toEqual([]);
    expect(
      (await a.sb.from('inventory_changes').select('id').eq('organization_id', a.org)).data,
    ).toEqual([]);
    expect(
      (await service.from('invoices').select('paid_at').eq('organization_id', a.org)).data?.every(
        (row) => row.paid_at === null,
      ),
    ).toBe(true);
  });
  it('persists purchase, partial payment, credit and refund separately, including crash-after-commit replay and competing workers', async () => {
    a = await operator();
    const purchase = await draft('invoice', '100.00', 'BILL-local');
    const bought = receipt(await post(a.sb, await command(purchase.id)));
    const purchaseId = bought.events[0]!.eventId;
    const credit = await draft('credit_note', '-20.00', 'CREDIT-local');
    const creditCommand = await command(credit.id, purchaseId);
    expect(
      (await service.rpc('write_invoice_capture_v1', { p_input: creditCommand })).error?.code,
    ).toBe('42501');
    expect(
      (await b.sb.rpc('write_invoice_capture_v1', { p_input: creditCommand })).error?.code,
    ).toBe('42501');
    const competing = await Promise.all(Array.from({ length: 6 }, () => post(a.sb, creditCommand)));
    for (const saved of competing) expect(saved).toEqual(competing[0]);
    // The actual transaction committed even if its client discarded the HTTP response.
    expect(await post(a.sb, creditCommand)).toEqual(competing[0]);
    const credited = receipt(competing[0]!);
    const payment = await draft('statement', '70.00', 'PAY-local');
    const paymentCommand = await command(payment.id, purchaseId);
    const unacknowledged = {
      ...z.record(z.string(), z.json()).parse(paymentCommand),
      paymentEvidenceChecked: false,
    };
    expect(
      (await a.sb.rpc('write_invoice_capture_v1', { p_input: unacknowledged })).error?.code,
    ).toBe('22023');
    const paid = receipt(await post(a.sb, paymentCommand));
    const refund = await draft('statement', '-10.00', 'REFUND-local');
    await post(a.sb, await command(refund.id, paid.events[0]!.eventId));
    const copy = await draft('credit_note', '-20.00', 'CREDIT-local');
    expect((await post(a.sb, await command(copy.id, purchaseId))).state).toBe('needs_review');
    expect((await post(a.sb, await command(copy.id, purchaseId, credited.claimId))).state).toBe(
      'linked',
    );
    const facts = await a.sb
      .from('purchase_facts_v1')
      .select('measure_kind,amount_minor')
      .eq('organization_id', a.org);
    expect(facts.error).toBeNull();
    expect(facts.data).toHaveLength(4);
    expect(facts.data).toEqual(
      expect.arrayContaining([
        { measure_kind: 'verified_purchase', amount_minor: '10000' },
        { measure_kind: 'supplier_credit', amount_minor: '-2000' },
        { measure_kind: 'cash_settlement', amount_minor: '7000' },
        { measure_kind: 'cash_refund', amount_minor: '-1000' },
      ]),
    );
    expect(await loadPurchaseReconciliation(a.sb, bought.claimId)).toMatchObject({
      purchasedMinor: '10000',
      creditedMinor: '-2000',
      netPurchasedMinor: '8000',
      paidMinor: '6000',
      remainingPayableMinor: '2000',
    });
    expect(
      (await a.sb.from('inventory_changes').select('id').eq('organization_id', a.org)).data,
    ).toEqual([]);
    expect(
      (await service.from('invoices').select('paid_at').eq('organization_id', a.org)).data?.every(
        (row) => row.paid_at === null,
      ),
    ).toBe(true);
    expect(
      (
        await b.sb.rpc('load_purchase_review_targets_v1', {
          p_review: credit.id,
          p_ids: [purchaseId],
        })
      ).error?.code,
    ).toBe('42501');
    expect((await b.sb.storage.from('invoices').download(credit.sourcePath)).error).not.toBeNull();
  });
  it('allocates native invoices to a real recorded order atomically, with concurrent remaining-limit enforcement', async () => {
    a = await operator();
    const original = await draft('invoice', '150.00', 'ORDER-local');
    const source = z.record(z.string(), z.json()).parse(await command(original.id));
    const order = purchaseConfirmationSchema.parse(source.confirmation);
    if (order.action !== 'post') throw Error('Expected order fixture input');
    order.purchase.evidence.documentType = 'other';
    order.purchase.facts = order.purchase.facts.map((f) => ({
      ...f,
      measureKind: 'order_commitment',
    }));
    // Synthetic upstream order evidence, posted through the real existing protected service.
    expect(
      (
        await service.from('invoices').insert({
          id: original.id,
          organization_id: a.org,
          vendor_name: order.identity.supplier,
          invoice_date: order.identity.businessDate,
          file_url: original.sourcePath,
        })
      ).error,
    ).toBeNull();
    const recorded = await a.sb.rpc('confirm_purchase_invoice_v1', {
      p_input: z.json().parse({
        command: order,
        sourceHash: original.sourceHash,
        expectedFilePath: original.sourcePath,
      }),
    });
    expect(recorded.error).toBeNull();
    const orderFact = z
      .object({ purchase: z.object({ events: z.array(z.object({ eventId: z.uuid() })) }) })
      .parse(recorded.data).purchase.events[0]!.eventId;
    const first = await draft('invoice', '100.00', 'PARTIAL-A');
    const second = await draft('invoice', '100.00', 'PARTIAL-B');
    const commands = await Promise.all(
      [first, second].map(async (d) => {
        const value = z
          .record(z.string(), z.json())
          .parse(await command(d.id, orderFact, null, '100.00'));
        const confirmation = purchaseConfirmationSchema.parse(value.confirmation);
        if (confirmation.action !== 'post') throw Error('Expected purchase');
        confirmation.distinctPurchase = true;
        return z.json().parse({ ...value, confirmation });
      }),
    );
    const attempts = await Promise.all(
      commands.map((p_input) => a.sb.rpc('write_invoice_capture_v1', { p_input })),
    );
    expect(attempts.filter((r) => r.error === null)).toHaveLength(1);
    expect(attempts.find((r) => r.error)?.error).toMatchObject({
      code: '22023',
      message: 'invalid: Allocation exceeds remaining target amount',
    });
    const winnerIndex = attempts.findIndex((r) => !r.error);
    const confirmed = reviewDraftSchema.parse(attempts[winnerIndex]!.data);
    expect(await post(a.sb, commands[winnerIndex]!)).toEqual(confirmed);
    const bought = receipt(confirmed);
    const payment = await draft('statement', '70.00', 'ORDER-PAYMENT');
    await post(a.sb, await command(payment.id, bought.events[0]!.eventId));
    expect(await loadPurchaseReconciliation(a.sb, bought.claimId)).toMatchObject({
      purchasedMinor: '10000',
      paidMinor: '7000',
      committedMinor: '15000',
      remainingCommitmentMinor: '5000',
    });
    expect(
      (
        await a.sb
          .from('purchase_facts_v1')
          .select('id')
          .eq('organization_id', a.org)
          .eq('measure_kind', 'verified_purchase')
      ).data,
    ).toHaveLength(1);
    expect(
      (await a.sb.from('inventory_changes').select('id').eq('organization_id', a.org)).data,
    ).toEqual([]);
    const loser = [first, second][1 - winnerIndex]!;
    const loaded = await loadPurchaseReview(a.sb, { id: loser.id });
    if (!loaded.ok) throw Error('Expected pending losing review');
    expect(reviewContextSchema.parse(loaded.data).draft.state).toBe('pending');
  });
});
