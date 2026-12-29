import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type { Database, InvoiceDocumentV2, Json } from '@procuremate/shared-types';
import { reviewDraftSchema } from '../../../lib/invoices/purchase-review';
import { openSavedReviews, type SavedReview } from '../helpers/purchase-review';
import { QA_ADMIN_EMAIL, QA_PASSWORD } from '../helpers/qa-org';
import { completeInvoiceSource } from '../../fixtures/invoice-documents';
import { normalizeInvoiceDocument } from '../../../lib/invoices/invoice-document';
import { reconcileInvoice } from '../../../lib/claude/invoice-reconcile';

test.skip(process.env.QA_REQUIRE_LOCAL !== '1', 'Requires owned disposable Supabase');

test('native review persists order, purchase, credit, payment and refund evidence and reconciles the real report', async ({
  page,
}) => {
  // This full financial journey now includes durable split/unallocated refunds,
  // shipment and cancellation review. Keep individual assertion timeouts intact.
  test.setTimeout(150_000);
  const browserErrors: string[] = [];
  page.on('pageerror', (error) => browserErrors.push(error.message));
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  expect(new URL(url).protocol).toBe('http:');
  expect(['localhost', '127.0.0.1']).toContain(new URL(url).hostname);
  const sb = createClient<Database>(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const login = await sb.auth.signInWithPassword({ email: QA_ADMIN_EMAIL, password: QA_PASSWORD });
  expect(login.error).toBeNull();
  const member = await sb
    .from('users')
    .select('organization_id')
    .eq('id', login.data.user!.id)
    .single();
  expect(member.error).toBeNull();
  const org = member.data!.organization_id;
  const before = await sb
    .from('inventory_changes')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', org);
  const supplier = `Native financial ${randomUUID().slice(0, 8)}`;
  const orderReference = `ORDER-${randomUUID()}`;
  await page.goto(`/reports/spend?supplier=${encodeURIComponent(supplier.toLowerCase())}`);
  const origin = new URL(page.url()).origin;
  async function retainedDraft(
    kind: InvoiceDocumentV2['document_type'],
    amount: string | null,
    reference: string,
  ) {
    const id = randomUUID(),
      path = `org/${org}/financial-${id}.pdf`;
    // External extraction input only: internal Storage, API, Auth, review, SQL and reports are real.
    const source = completeInvoiceSource();
    source.vendor_name = supplier;
    source.invoice_date = new Date().toISOString().slice(0, 10);
    source.invoice_number = reference;
    source.document_type = kind;
    source.amounts = { subtotal: amount, gross: amount, paid_amount: null, balance_due: null };
    source.lines = [{ ...source.lines[0]!, amount, quantity: null, unit_price: null }];
    if (amount === null) {
      source.invoice_date = null;
      source.currency = null;
    }
    const normalized = normalizeInvoiceDocument(source);
    const document = { ...normalized, trust: reconcileInvoice(normalized) };
    expect(
      (
        await sb.storage
          .from('invoices')
          .upload(path, Buffer.from(`%PDF-local-fixture-${id}`), { contentType: 'application/pdf' })
      ).error,
    ).toBeNull();
    const response = await page.request.post('/api/buy/purchase-review', {
      headers: { origin },
      data: {
        action: 'create',
        id,
        requestId: randomUUID(),
        revision: 0,
        sourcePath: path,
        document,
      },
    });
    expect(response.status()).toBe(200);
    return id;
  }
  const bill = await retainedDraft('invoice', '100.00', 'BILL-local');
  await retainedDraft('credit_note', '-20.00', 'CREDIT-local');
  const paid = await retainedDraft('statement', '70.00', 'PAY-local');
  await retainedDraft('statement', '-10.00', 'REFUND-local');
  const orderId = await retainedDraft('unknown', '150.00', orderReference);
  async function openSavedReview(name: RegExp, matches: (entry: SavedReview) => boolean) {
    expect(browserErrors, 'Browser scripts must parse before review can open').toEqual([]);
    await openSavedReviews(page, matches);
    await page.getByRole('button', { name }).click();
    await expect(page.getByRole('region', { name: 'Original source', exact: true })).toBeVisible();
  }
  async function open(amount: string) {
    await openSavedReview(
      new RegExp(`${supplier}.*USD ${amount.replace('.', '\\.')}.*pending`),
      (entry) => entry.supplier === supplier && entry.gross === amount && entry.state === 'pending',
    );
  }
  async function chooseOriginal(label: string, id: string) {
    // The owned backend intentionally retains older runs and 10k scale records.
    // Use the real paginated search; the desired fact need not be on page one.
    await page
      .getByRole('textbox', { name: 'Find original financial records', exact: true })
      .fill(supplier);
    const response = page.waitForResponse((value) => {
      const target = new URL(value.url());
      return (
        target.pathname === '/api/buy/purchase-review' &&
        target.searchParams.has('targetKind') &&
        target.searchParams.get('query') === supplier
      );
    });
    await page.getByRole('button', { name: 'Find financial records', exact: true }).click();
    expect((await response).status()).toBe(200);
    await page.getByRole('combobox', { name: label, exact: true }).selectOption(id);
  }
  async function confirm(label: string, expectedState = 'confirmed') {
    const receipt = page.waitForResponse(
      (r) => r.url().endsWith('/api/buy/purchase-review') && r.request().method() === 'POST',
    );
    await page.getByLabel(/I checked this (purchase|shipment)/).check();
    await page.getByRole('button', { name: label, exact: true }).click();
    const response = await receipt;
    expect(response.status()).toBe(200);
    const body = (await response.json()) as { data: { state: string } };
    expect(body.data.state).toBe(expectedState);
    return response.request().postDataJSON() as Record<string, unknown>;
  }
  await open('150.00');
  await page
    .getByRole('combobox', { name: 'Document type', exact: true })
    .selectOption('order_confirmation');
  await page
    .getByRole('combobox', { name: 'Exact inventory product', exact: true })
    .selectOption('unallocated');
  const savePurpose = page.waitForResponse(
    (r) => r.url().endsWith('/api/buy/purchase-review') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Save for later', exact: true }).click();
  expect((await savePurpose).status()).toBe(200);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await open('150.00');
  await expect(page.getByRole('combobox', { name: 'Document type', exact: true })).toHaveValue(
    'order_confirmation',
  );
  const orderCommand = await confirm('Record order commitment');
  const orderRetry = await page.request.post('/api/buy/purchase-review', {
    headers: { origin },
    data: orderCommand,
  });
  expect(orderRetry.status()).toBe(200);
  await expect(
    page.getByText('Order commitment recorded. No purchase, payment or stock was added.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Receive items separately' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  const orderEvidence = await sb
    .from('purchase_evidence')
    .select('claim_id')
    .eq('invoice_id', orderId)
    .single();
  expect(orderEvidence.error).toBeNull();
  const orderFacts = await sb
    .from('spend_events')
    .select('id,measure_kind,amount_minor')
    .eq('claim_id', orderEvidence.data!.claim_id);
  expect(orderFacts.error).toBeNull();
  expect(orderFacts.data).toEqual([
    { id: expect.any(String), measure_kind: 'order_commitment', amount_minor: 15000 },
  ]);
  const recordedOrder = orderFacts.data![0]!.id;
  await open('100.00');
  await page
    .getByRole('combobox', { name: 'Exact inventory product', exact: true })
    .selectOption('unallocated');
  await page.locator('summary').filter({ hasText: 'Match a recorded order (optional)' }).click();
  const orderLinks = page.getByRole('region', { name: 'Recorded order links' });
  await orderLinks.getByLabel('Find original financial records').fill(orderReference);
  await orderLinks.getByRole('button', { name: 'Find financial records', exact: true }).click();
  await expect(orderLinks.getByRole('option').filter({ hasText: orderReference })).toHaveCount(1);
  await page
    .getByRole('combobox', { name: 'Recorded order', exact: true })
    .selectOption(recordedOrder);
  await page.getByLabel('Amount applied to this order (USD)', { exact: true }).fill('100.00');
  const savedOrder = page.waitForResponse(
    (r) => r.url().endsWith('/api/buy/purchase-review') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Save for later', exact: true }).click();
  expect((await savedOrder).status()).toBe(200);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await open('100.00');
  await expect(page.getByRole('combobox', { name: 'Recorded order', exact: true })).toHaveValue(
    recordedOrder,
  );
  await expect(page.getByLabel('Amount applied to this order (USD)', { exact: true })).toHaveValue(
    '100.00',
  );
  const invoiceCommand = await confirm('Confirm purchase');
  const invoiceRetry = await page.request.post('/api/buy/purchase-review', {
    headers: { origin },
    data: invoiceCommand,
  });
  expect(invoiceRetry.status()).toBe(200);
  await expect(
    page.getByText('Purchase confirmed. Stock and payment have not changed.'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  const evidence = await sb
    .from('purchase_evidence')
    .select('claim_id')
    .eq('invoice_id', bill)
    .single();
  expect(evidence.error).toBeNull();
  const fact = await sb
    .from('purchase_facts_v1')
    .select('id')
    .eq('claim_id', evidence.data!.claim_id)
    .single();
  expect(fact.error).toBeNull();
  await open('-20.00');
  await chooseOriginal('Original purchase', fact.data!.id!);
  const creditCommand = await confirm('Record supplier credit');
  await expect(
    page.getByText('Supplier credit recorded. No payment or stock changed.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Receive items separately' })).toHaveCount(0);
  const retries = await Promise.all(
    Array.from({ length: 4 }, () =>
      page.request.post('/api/buy/purchase-review', { headers: { origin }, data: creditCommand }),
    ),
  );
  for (const response of retries) expect(response.status()).toBe(200);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await open('70.00');
  await chooseOriginal('Original purchase', fact.data!.id!);
  await expect(page.getByRole('button', { name: 'Record payment evidence' })).toBeDisabled();
  await page.getByLabel(/I verified actual payment or refund evidence/).check();
  await confirm('Record payment evidence');
  await expect(
    page.getByText('Payment evidence recorded. No payment was sent and stock has not changed.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Receive items separately' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  const paymentEvidence = await sb
    .from('purchase_evidence')
    .select('claim_id')
    .eq('invoice_id', paid)
    .single();
  expect(paymentEvidence.error).toBeNull();
  const paymentFact = await sb
    .from('purchase_facts_v1')
    .select('id')
    .eq('claim_id', paymentEvidence.data!.claim_id)
    .single();
  expect(paymentFact.error).toBeNull();
  await open('-10.00');
  await chooseOriginal('Original payment', paymentFact.data!.id!);
  await page.getByLabel(/I verified actual payment or refund evidence/).check();
  await confirm('Record payment evidence');
  await expect(
    page.getByText('Payment evidence recorded. No payment was sent and stock has not changed.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Receive items separately' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await page.reload();
  await expect(
    page.getByText('Captured spend from verified purchases', { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Captured spend in this scope', exact: true }),
  ).toContainText('USD 80.00');
  await expect(
    page.getByRole('region', {
      name: 'Recorded payments less refunds in this payment-date window',
      exact: true,
    }),
  ).toContainText('USD 60.00');
  await expect(
    page.getByRole('region', {
      name: 'Remaining commitments on orders from this window',
      exact: true,
    }),
  ).toContainText('USD 50.00');
  const csvLink = page.getByRole('link', { name: 'Download purchases (CSV)' });
  const reportUrl = new URL((await csvLink.getAttribute('href'))!, page.url());
  const purchases = await page.request.get(reportUrl.toString());
  expect(purchases.status()).toBe(200);
  // C04 normalizes supplier grouping keys; the review preserves the original source spelling.
  const rows = (await purchases.text())
    .split(/\r?\n/)
    .filter((line) => line.includes(supplier.toLowerCase()));
  expect(rows).toHaveLength(2);
  expect(rows.join('\n')).toContain('10000');
  expect(rows.join('\n')).toContain('-2000');
  const request = JSON.parse(reportUrl.searchParams.get('request')!) as Record<string, unknown>;
  reportUrl.searchParams.set(
    'request',
    JSON.stringify({ ...request, dateBasis: 'payment_settlement_at' }),
  );
  const payment = await page.request.get(reportUrl.toString());
  expect(payment.status()).toBe(200);
  const cashRows = (await payment.text())
    .split(/\r?\n/)
    .filter((line) => line.includes(supplier.toLowerCase()));
  expect(cashRows).toHaveLength(2);
  expect(cashRows.join('\n')).toContain('7000');
  expect(cashRows.join('\n')).toContain('-1000');
  // A real retained-file payment may have no purchase allocation. Review its
  // refund through the same UI without manufacturing a purchase or paid invoice.
  const imported = await page.request.post('/api/buy/purchase-import', {
    headers: { origin },
    data: {
      format: 'json',
      namespace: `unallocated-${randomUUID()}`,
      sourceRights: true,
      ownPersonalization: false,
      content: JSON.stringify([
        {
          id: 'unallocated',
          kind: 'payment',
          date: new Date().toISOString().slice(0, 10),
          supplier,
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
    },
  });
  expect(imported.status()).toBe(200);
  const retained = (await imported.json()) as { data: { fileId: string; hash: string } };
  const posted = await page.request.post(`/api/buy/purchase-import/${retained.data.fileId}`, {
    headers: { origin },
    data: {
      expectedHash: retained.data.hash,
      reviewed: true,
      decisions: [
        {
          recordId: 'unallocated',
          distinctPurchase: true,
          linkClaimId: null,
          originalEventId: null,
          paymentTargetId: null,
        },
      ],
    },
  });
  expect(posted.status()).toBe(200);
  const original = (await posted.json()) as {
    data: {
      state: string;
      receipts: {
        receipt: {
          purchase: { events: { eventId: string }[] };
        };
      }[];
    };
  };
  expect(original.data.state).toBe('complete');
  const unallocatedPayment = original.data.receipts[0]!.receipt.purchase.events[0]!.eventId;
  const unallocatedRefund = await retainedDraft('statement', '-20.00', 'UNALLOCATED-REFUND');
  await open('-20.00');
  await chooseOriginal('Original payment', unallocatedPayment);
  await expect(
    page.getByText('Unallocated payments stay unallocated.', { exact: false }),
  ).toBeVisible();
  await page.getByLabel(/I verified actual payment or refund evidence/).check();
  const refundCommand = await confirm('Record payment evidence');
  const refunded = await page.request.post('/api/buy/purchase-review', {
    headers: { origin },
    data: refundCommand,
  });
  expect(refunded.status()).toBe(200);
  await expect(page.getByRole('button', { name: 'Receive items separately' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  const refundEvidence = await sb
    .from('purchase_evidence')
    .select('claim_id')
    .eq('invoice_id', unallocatedRefund)
    .single();
  expect(refundEvidence.error).toBeNull();
  const refundFact = await sb
    .from('purchase_facts_v1')
    .select('id,measure_kind,amount_minor,original_event_id')
    .eq('claim_id', refundEvidence.data!.claim_id)
    .single();
  expect(refundFact.error).toBeNull();
  expect(refundFact.data).toMatchObject({
    measure_kind: 'cash_refund',
    amount_minor: '-2000',
    original_event_id: unallocatedPayment,
  });
  const refundLinks = await sb
    .from('spend_evidence_allocations')
    .select('id')
    .eq('spend_event_id', refundFact.data!.id!)
    .eq('allocation_basis', 'financial_fact');
  expect(refundLinks.error).toBeNull();
  expect(refundLinks.data).toEqual([]);
  await page.reload();
  await expect(
    page.getByRole('region', { name: 'Captured spend in this scope', exact: true }),
  ).toContainText('USD 80.00');
  await expect(
    page.getByRole('region', {
      name: 'Recorded payments less refunds in this payment-date window',
      exact: true,
    }),
  ).toContainText('USD 110.00');
  const unallocatedCash = await page.request.get(reportUrl.toString());
  expect(unallocatedCash.status()).toBe(200);
  const unallocatedRows = (await unallocatedCash.text())
    .split(/\r?\n/)
    .filter((line) => line.includes(supplier.toLowerCase()));
  expect(unallocatedRows).toHaveLength(4);
  expect(unallocatedRows.join('\n')).toContain('-2000');
  // A split payment is synthetic upstream evidence, posted through the same real
  // protected writer. The refund selection/save/confirmation below is the real UI.
  const secondBill = await retainedDraft('invoice', '40.00', 'SPLIT-BILL');
  await open('40.00');
  await page
    .getByRole('combobox', { name: 'Exact inventory product', exact: true })
    .selectOption('unallocated');
  await confirm('Confirm purchase');
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  const secondEvidence = await sb
    .from('purchase_evidence')
    .select('claim_id')
    .eq('invoice_id', secondBill)
    .single();
  expect(secondEvidence.error).toBeNull();
  const secondFact = await sb
    .from('purchase_facts_v1')
    .select('id')
    .eq('claim_id', secondEvidence.data!.claim_id)
    .single();
  expect(secondFact.error).toBeNull();
  const splitPayment = await retainedDraft('statement', '30.00', 'SPLIT-PAYMENT');
  const splitDraftResponse = await sb.rpc('load_invoice_capture_v2', { p_id: splitPayment });
  expect(splitDraftResponse.error).toBeNull();
  const splitDraft = reviewDraftSchema.parse((splitDraftResponse.data as { draft: Json }).draft);
  const splitRequest = {
    p_input: {
      action: 'confirm',
      id: splitPayment,
      requestId: randomUUID(),
      revision: splitDraft.revision,
      document: splitDraft.document as unknown as Json,
      choices: [],
      checkedSource: true,
      paymentEvidenceChecked: true,
      sourceHash: splitDraft.sourceHash,
      confirmation: {
        version: 'purchase-confirmation-v1',
        action: 'post',
        invoiceId: splitPayment,
        distinctPurchase: false,
        identity: {
          supplier,
          reference: 'SPLIT-PAYMENT',
          businessDate: splitDraft.document.invoice_date,
          currency: 'USD',
          exponent: 2,
          grossMinor: '3000',
        },
        links: [
          { sourceLineId: '1', targetEventId: fact.data!.id, amountMinor: '2000' },
          { sourceLineId: '1', targetEventId: secondFact.data!.id, amountMinor: '1000' },
        ],
        purchase: {
          version: 'restock-v2-binding-2026-10-25-draft.1',
          source: {
            provider: 'manual',
            connectionId: null,
            objectId: `invoice:${splitPayment}`,
            revision: '1',
          },
          evidence: {
            documentId: `invoice:${splitPayment}`,
            invoiceId: splitPayment,
            documentType: 'payment_statement',
            transformVersion: 'purchase-confirmation-v1',
          },
          businessDate: splitDraft.document.invoice_date,
          occurredAt: null,
          buyerUserId: null,
          eligibility: {
            ownAnalytics: true,
            ownPersonalization: false,
            crossOrg: false,
            modelTraining: false,
          },
          facts: [
            {
              lineId: '1',
              measureKind: 'cash_settlement',
              money: { amountMinor: '3000', currency: 'USD', exponent: 2 },
              amountBasis: 'cash',
              quantity: null,
              unit: null,
              inventoryItemId: null,
              itemName: null,
              vendorName: supplier,
              category: null,
              originalEventId: null,
              merchandiseMinor: null,
              adjustments: [],
              mapping: null,
              allocations: [
                {
                  evidenceLineId: '1',
                  amountMinor: '3000',
                  quantity: null,
                  orderLineId: null,
                  inventoryChangeId: null,
                },
              ],
              unallocatedMinor: '0',
            },
          ],
        },
      },
    },
  };
  const splitPosted = await sb.rpc('write_invoice_capture_v2', splitRequest);
  expect(splitPosted.error).toBeNull();
  expect(reviewDraftSchema.parse(splitPosted.data).state).toBe('confirmed');
  const splitEvidence = await sb
    .from('purchase_evidence')
    .select('claim_id')
    .eq('invoice_id', splitPayment)
    .single();
  expect(splitEvidence.error).toBeNull();
  const splitFact = await sb
    .from('purchase_facts_v1')
    .select('id')
    .eq('claim_id', splitEvidence.data!.claim_id)
    .single();
  expect(splitFact.error).toBeNull();
  await retainedDraft('statement', '-10.00', 'SPLIT-REFUND');
  await open('-10.00');
  await chooseOriginal('Original payment', splitFact.data!.id!);
  await expect(page.getByLabel('Refund for BILL-local (USD)', { exact: true })).toHaveValue('');
  await page.getByLabel('Refund for BILL-local (USD)', { exact: true }).fill('6.25');
  await page.getByLabel('Refund for SPLIT-BILL (USD)', { exact: true }).fill('3.75');
  await page.getByLabel(/I verified actual payment or refund evidence/).check();
  const savedSplit = page.waitForResponse(
    (r) => r.url().endsWith('/api/buy/purchase-review') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Save for later', exact: true }).click();
  expect((await savedSplit).status()).toBe(200);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await open('-10.00');
  await expect(page.getByLabel('Refund for BILL-local (USD)', { exact: true })).toHaveValue('6.25');
  await expect(page.getByLabel('Refund for SPLIT-BILL (USD)', { exact: true })).toHaveValue('3.75');
  await confirm('Record payment evidence', 'needs_review');
  // Same supplier/date/amount as the earlier refund must require an explicit
  // separate-record decision, even though this refund names another payment.
  await expect(page.getByRole('region', { name: 'Possible duplicate purchases' })).toContainText(
    'REFUND-local',
  );
  const splitCommand = await confirm('This is a separate financial record');
  expect(
    (
      await page.request.post('/api/buy/purchase-review', {
        headers: { origin },
        data: splitCommand,
      })
    ).status(),
  ).toBe(200);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await page.reload();
  await expect(
    page.getByRole('region', { name: 'Captured spend in this scope', exact: true }),
  ).toContainText('USD 120.00');
  await expect(
    page.getByRole('region', {
      name: 'Recorded payments less refunds in this payment-date window',
      exact: true,
    }),
  ).toContainText('USD 130.00');
  const splitCash = await page.request.get(reportUrl.toString());
  expect(splitCash.status()).toBe(200);
  const splitCashRows = (await splitCash.text())
    .split(/\r?\n/)
    .filter((line) => line.includes(supplier.toLowerCase()));
  expect(splitCashRows).toHaveLength(6);
  expect(splitCashRows.join('\n')).toContain('3000');
  const cancellationId = await retainedDraft('unknown', '-20.00', 'CANCEL-local');
  await open('-20.00');
  await page
    .getByRole('combobox', { name: 'Document type', exact: true })
    .selectOption('cancellation');
  await chooseOriginal('Original order', orderFacts.data![0]!.id);
  await expect(page.getByText(/does not cancel an order with a supplier/)).toBeVisible();
  const savedCancellation = page.waitForResponse(
    (r) => r.url().endsWith('/api/buy/purchase-review') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Save for later', exact: true }).click();
  expect((await savedCancellation).status()).toBe(200);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await open('-20.00');
  await expect(page.getByRole('combobox', { name: 'Document type', exact: true })).toHaveValue(
    'cancellation',
  );
  await expect(page.getByRole('combobox', { name: 'Original order', exact: true })).toHaveValue(
    orderFacts.data![0]!.id,
  );
  const cancellationCommand = await confirm('Record cancellation evidence');
  await expect(
    page.getByText(
      'Cancellation evidence recorded. The commitment was reduced; purchases, payments and stock have not changed.',
    ),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Receive items separately' })).toHaveCount(0);
  expect(
    (
      await page.request.post('/api/buy/purchase-review', {
        headers: { origin },
        data: cancellationCommand,
      })
    ).status(),
  ).toBe(200);
  const cancelled = await sb
    .from('purchase_evidence')
    .select('claim_id')
    .eq('invoice_id', cancellationId)
    .single();
  expect(cancelled.error).toBeNull();
  const amendment = await sb
    .from('purchase_facts_v1')
    .select('measure_kind,amount_minor,original_event_id')
    .eq('claim_id', cancelled.data!.claim_id);
  expect(amendment.error).toBeNull();
  expect(amendment.data).toEqual([
    {
      measure_kind: 'order_commitment',
      amount_minor: '-2000',
      original_event_id: orderFacts.data![0]!.id,
    },
  ]);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await page.reload();
  await expect(
    page.getByRole('region', { name: 'Captured spend in this scope', exact: true }),
  ).toContainText('USD 120.00');
  await expect(
    page.getByRole('region', {
      name: 'Recorded payments less refunds in this payment-date window',
      exact: true,
    }),
  ).toContainText('USD 130.00');
  await expect(
    page.getByRole('region', {
      name: 'Remaining commitments on orders from this window',
      exact: true,
    }),
  ).toContainText('USD 30.00');
  const shipmentId = await retainedDraft('unknown', null, 'SHIP-local');
  async function openShipment(state: 'pending' | 'linked') {
    await openSavedReview(
      new RegExp(`${supplier}.*Date unknown.*Currency unknown Amount unknown.*${state}`),
      (entry) => entry.id === shipmentId && entry.state === state,
    );
  }
  await openShipment('pending');
  await page.getByRole('combobox', { name: 'Document type', exact: true }).selectOption('shipment');
  await expect(page.getByText(/Unknown amounts and dates stay unknown/)).toBeVisible();
  await chooseOriginal('Original order', recordedOrder);
  const saveShipment = page.waitForResponse(
    (r) => r.url().endsWith('/api/buy/purchase-review') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Save for later', exact: true }).click();
  expect((await saveShipment).status()).toBe(200);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await openShipment('pending');
  await expect(page.getByRole('combobox', { name: 'Document type', exact: true })).toHaveValue(
    'shipment',
  );
  await expect(page.getByRole('combobox', { name: 'Original order', exact: true })).toHaveValue(
    recordedOrder,
  );
  const shipmentCommand = await confirm('Link shipment evidence', 'linked');
  await expect(
    page.getByText(
      'Shipment evidence linked. Receipt, payment, arrival and stock have not changed.',
    ),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Receive items separately' })).toHaveCount(0);
  expect(
    (
      await page.request.post('/api/buy/purchase-review', {
        headers: { origin },
        data: shipmentCommand,
      })
    ).status(),
  ).toBe(200);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await openShipment('linked');
  await expect(page.getByRole('combobox', { name: 'Original order', exact: true })).toHaveValue(
    recordedOrder,
  );
  await expect(page.getByRole('combobox', { name: 'Original order', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  const shipmentRead = await sb.rpc('load_invoice_capture_v2', { p_id: shipmentId });
  expect(shipmentRead.error).toBeNull();
  expect(shipmentRead.data).toMatchObject({
    draft: {
      state: 'linked',
      purpose: 'shipment',
      document: { invoice_date: null, currency: null, amounts: { gross: null } },
      result: {
        kind: 'shipment_evidence',
        orderEvents: [expect.objectContaining({ eventId: recordedOrder })],
      },
    },
  });
  expect((await sb.from('invoices').select('id').eq('id', shipmentId)).data).toEqual([]);
  await page.reload();
  await expect(
    page.getByRole('region', { name: 'Captured spend in this scope', exact: true }),
  ).toContainText('USD 120.00');
  await expect(
    page.getByRole('region', {
      name: 'Recorded payments less refunds in this payment-date window',
      exact: true,
    }),
  ).toContainText('USD 130.00');
  await expect(
    page.getByRole('region', {
      name: 'Remaining commitments on orders from this window',
      exact: true,
    }),
  ).toContainText('USD 30.00');
  // A partly allocated payment uses the same real financial transaction. The
  // browser must preserve explicit purchase/unallocated choices, never guess.
  const partialPayment = await retainedDraft('statement', '30.00', 'PARTIAL-PAYMENT');
  const partialLoaded = await sb.rpc('load_invoice_capture_v2', { p_id: partialPayment });
  expect(partialLoaded.error).toBeNull();
  const partialDraft = reviewDraftSchema.parse((partialLoaded.data as { draft: Json }).draft);
  const partialInput = structuredClone(splitRequest.p_input);
  partialInput.id = partialPayment;
  partialInput.requestId = randomUUID();
  partialInput.revision = partialDraft.revision;
  partialInput.document = partialDraft.document as unknown as Json;
  partialInput.sourceHash = partialDraft.sourceHash;
  partialInput.confirmation.invoiceId = partialPayment;
  partialInput.confirmation.distinctPurchase = true;
  partialInput.confirmation.identity.reference = 'PARTIAL-PAYMENT';
  partialInput.confirmation.purchase.source.objectId = `invoice:${partialPayment}`;
  partialInput.confirmation.purchase.evidence.documentId = `invoice:${partialPayment}`;
  partialInput.confirmation.purchase.evidence.invoiceId = partialPayment;
  partialInput.confirmation.links = [
    { sourceLineId: '1', targetEventId: secondFact.data!.id, amountMinor: '1000' },
  ];
  const partialPosted = await sb.rpc('write_invoice_capture_v2', { p_input: partialInput });
  expect(partialPosted.error).toBeNull();
  const partialResult = reviewDraftSchema.parse(partialPosted.data);
  expect(partialResult.state).toBe('confirmed');
  const partialEvidence = await sb
    .from('purchase_evidence')
    .select('claim_id')
    .eq('invoice_id', partialPayment)
    .single();
  expect(partialEvidence.error).toBeNull();
  const partialFact = await sb
    .from('purchase_facts_v1')
    .select('id')
    .eq('claim_id', partialEvidence.data!.claim_id)
    .single();
  expect(partialFact.error).toBeNull();
  const partialRefund = await retainedDraft('statement', '-12.00', 'PARTIAL-REFUND');
  await open('-12.00');
  await chooseOriginal('Original payment', partialFact.data!.id!);
  await expect(page.getByLabel('Unallocated refund (USD)', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Refund for SPLIT-BILL (USD)', { exact: true })).toHaveValue('');
  await page.getByLabel('Unallocated refund (USD)', { exact: true }).fill('8.00');
  await page.getByLabel('Refund for SPLIT-BILL (USD)', { exact: true }).fill('4.00');
  await page.getByLabel(/I verified actual payment or refund evidence/).check();
  const partialSaved = page.waitForResponse(
    (r) => r.url().endsWith('/api/buy/purchase-review') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Save for later', exact: true }).click();
  expect((await partialSaved).status()).toBe(200);
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await open('-12.00');
  await expect(page.getByLabel('Unallocated refund (USD)', { exact: true })).toHaveValue('8.00');
  await expect(page.getByLabel('Refund for SPLIT-BILL (USD)', { exact: true })).toHaveValue('4.00');
  const partialCommand = await confirm('Record payment evidence');
  expect(
    (
      await page.request.post('/api/buy/purchase-review', {
        headers: { origin },
        data: partialCommand,
      })
    ).status(),
  ).toBe(200);
  const partialRead = await sb.rpc('load_invoice_capture_v2', { p_id: partialRefund });
  expect(partialRead.error).toBeNull();
  expect(partialRead.data).toMatchObject({
    draft: {
      state: 'confirmed',
      choices: [
        expect.objectContaining({
          refundUnallocatedAmount: '8.00',
          refundAllocations: [{ targetEventId: secondFact.data!.id, amount: '4.00' }],
        }),
      ],
    },
  });
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await page.reload();
  await expect(
    page.getByRole('region', { name: 'Captured spend in this scope', exact: true }),
  ).toContainText('USD 120.00');
  await expect(
    page.getByRole('region', {
      name: 'Recorded payments less refunds in this payment-date window',
      exact: true,
    }),
  ).toContainText('USD 148.00');
  const partialCsv = await page.request.get(reportUrl.toString());
  expect(partialCsv.status()).toBe(200);
  const partialRows = (await partialCsv.text())
    .split(/\r?\n/)
    .filter((row) => row.includes(supplier.toLowerCase()));
  expect(partialRows).toHaveLength(8);
  expect(partialRows.join('\n')).toContain('-1200');
  const after = await sb
    .from('inventory_changes')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', org);
  expect(after.error).toBeNull();
  expect(after.count).toBe(before.count);
  expect(browserErrors, 'Financial review must not produce browser runtime errors').toEqual([]);
});
