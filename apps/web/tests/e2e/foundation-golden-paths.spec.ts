import { test, expect } from '@playwright/test';
import { seedTestOrg, seedCanonical, serviceClient } from './helpers/foundation';

test.describe('Foundation golden paths', () => {
  test('1) add inventory via chat creates a row', async ({ page }) => {
    await seedTestOrg(page);
    await seedCanonical('Gloves');

    const res = await page.request.post('/api/chat/confirm', {
      data: { items: [{ name: 'Gloves', quantity: 3 }] },
    });
    expect(res.ok()).toBeTruthy();

    const list = await page.request.get('/api/inventory');
    const body = (await list.json()) as {
      data: Array<{ display_name: string; quantity_on_hand: number }>;
    };
    const row = body.data.find((r) => r.display_name === 'Gloves');
    expect(row).toBeDefined();
    if (!row) throw new Error('expected Gloves row');
    expect(row.quantity_on_hand).toBe(3);
  });

  test('2) vision-vs-chat conflict freezes urgency until resolved', async ({ page }) => {
    const { orgId } = await seedTestOrg(page);
    const canonical = await seedCanonical('Bandages');
    const sb = serviceClient();

    // Create an item via the gated RPC by hitting the API as the seeded user.
    const create = await page.request.post('/api/inventory', {
      data: { canonical_item_id: canonical, display_name: 'Bandages', quantity_on_hand: 10 },
    });
    expect(create.status()).toBe(201);
    const createBody = (await create.json()) as { data: { id: string } };
    const itemId = createBody.data.id;

    // Insert a vision-vs-chat conflict directly via service-role
    await sb.from('inventory_conflicts').insert({
      inventory_item_id: itemId,
      organization_id: orgId,
      conflict_type: 'vision_vs_chat',
      value_a: { source: 'chat', count: 10 },
      value_b: { source: 'vision', count: 7 },
    });

    const detail = await page.request.get(`/api/inventory/${itemId}`);
    const detailBody = (await detail.json()) as { data: { urgency_frozen: boolean } };
    expect(detailBody.data.urgency_frozen).toBe(true);

    // Drive the conflict resolution through the UI: open list, click pill,
    // pick the "vision" option in the modal, submit, confirm pill disappears.
    await page.goto('/inventory');
    await page.getByRole('link', { name: /conflict.*resolve/i }).click();
    await page.getByLabel(/vision/i).check();
    await page.getByRole('button', { name: /resolve/i }).click();
    await expect(page.getByRole('link', { name: /conflict.*resolve/i })).toHaveCount(0);

    const after = await page.request.get(`/api/inventory/${itemId}`);
    const afterBody = (await after.json()) as { data: { urgency_frozen: boolean } };
    expect(afterBody.data.urgency_frozen).toBe(false);
  });

  test('3) soft-remove cancels active recommendations', async ({ page }) => {
    const { orgId } = await seedTestOrg(page);
    const canonical = await seedCanonical('Wipes');
    const sb = serviceClient();

    const create = await page.request.post('/api/inventory', {
      data: { canonical_item_id: canonical, display_name: 'Wipes', quantity_on_hand: 5 },
    });
    const createBody = (await create.json()) as { data: { id: string } };
    const itemId = createBody.data.id;

    const { data: vendor } = await sb
      .from('vendors')
      .insert({ organization_id: orgId, name: 'Acme' })
      .select('id')
      .single();
    if (!vendor) throw new Error('expected vendor row');
    const { data: rec } = await sb
      .from('recommendations')
      .insert({
        organization_id: orgId,
        inventory_item_id: itemId,
        suggested_vendor_id: vendor.id as string,
        suggested_unit_price: 5.0,
        suggested_landed_cost: 6.0,
        kind: 'exact_match',
        why: 'cheaper',
      })
      .select('id')
      .single();
    if (!rec) throw new Error('expected recommendation row');

    const del = await page.request.delete(`/api/inventory/${itemId}`, {
      data: { reason: 'discontinued' },
    });
    expect(del.status()).toBe(204);

    const { data: recAfter } = await sb
      .from('recommendations')
      .select('status, cancelled_reason')
      .eq('id', rec.id as string)
      .single();
    if (!recAfter) throw new Error('expected recommendation row after delete');
    expect(recAfter.status).toBe('cancelled_item_removed');
    expect(recAfter.cancelled_reason).toBe('item_soft_removed');
  });

  test('4) invoice confirm writes inventory_changes', async ({ page }) => {
    const { orgId } = await seedTestOrg(page);
    const canonical = await seedCanonical('Syringes');
    const sb = serviceClient();

    const create = await page.request.post('/api/inventory', {
      data: { canonical_item_id: canonical, display_name: 'Syringes', quantity_on_hand: 0 },
    });
    const createBody = (await create.json()) as { data: { id: string } };
    const itemId = createBody.data.id;

    const { data: invoice } = await sb
      .from('invoices')
      .insert({
        organization_id: orgId,
        vendor_name: 'Acme',
        invoice_date: new Date().toISOString().slice(0, 10),
      })
      .select('id')
      .single();
    if (!invoice) throw new Error('expected invoice row');

    // Confirm via service-role RPC (mirrors what the Mate AI service would do).
    await sb.rpc('confirm_invoice_parse', {
      p_invoice: invoice.id as string,
      p_confirmed_lines: [{ inventory_item_id: itemId, quantity: 25 }],
    });

    const { data: changes } = await sb
      .from('inventory_changes')
      .select('quantity_delta, source')
      .eq('inventory_item_id', itemId);
    expect(changes).toHaveLength(1);
    if (!changes || !changes[0]) throw new Error('expected inventory_changes row');
    expect(changes[0].quantity_delta).toBe(25);
    expect(changes[0].source).toBe('purchased');

    const { data: invAfter } = await sb
      .from('invoices')
      .select('review_status')
      .eq('id', invoice.id as string)
      .single();
    if (!invAfter) throw new Error('expected invoice row after confirm');
    expect(invAfter.review_status).toBe('approved');
  });

  test('5) soft-remove with undo expired → item removed and rec cancelled', async ({ page }) => {
    const { orgId } = await seedTestOrg(page);
    const canonical = await seedCanonical('Wipes');
    const sb = serviceClient();

    const create = await page.request.post('/api/inventory', {
      data: { canonical_item_id: canonical, display_name: 'Wipes', quantity_on_hand: 5 },
    });
    const {
      data: { id: itemId },
    } = (await create.json()) as { data: { id: string } };

    // Seed a vendor + active recommendation
    const { data: vendor } = await sb
      .from('vendors')
      .insert({ organization_id: orgId, name: 'Acme' })
      .select('id')
      .single();
    if (!vendor) throw new Error('vendor seed failed');
    await sb.from('recommendations').insert({
      organization_id: orgId,
      inventory_item_id: itemId,
      suggested_vendor_id: vendor.id as string,
      suggested_unit_price: 5,
      suggested_landed_cost: 6,
      kind: 'exact_match',
      why: 'cheaper',
    });

    await page.goto(`/inventory/${itemId}`);
    await page.getByRole('button', { name: /remove from inventory/i }).click();
    await page.getByRole('button', { name: /^remove$/i }).click();

    // Toast appears; let it expire
    await expect(page.getByText(/removing wipes/i)).toBeVisible();
    await page.waitForTimeout(6500);

    // Item gone from list
    await page.goto('/inventory');
    await expect(page.getByText(/^wipes$/i)).toHaveCount(0);

    // Recommendation cancelled via cascade trigger
    const { data: rec } = await sb
      .from('recommendations')
      .select('status')
      .eq('inventory_item_id', itemId)
      .single();
    expect(rec?.status).toBe('cancelled_item_removed');
  });

  test('6) soft-remove undo within window prevents removal', async ({ page }) => {
    await seedTestOrg(page);
    const canonical = await seedCanonical('Bandages');
    const sb = serviceClient();

    const create = await page.request.post('/api/inventory', {
      data: { canonical_item_id: canonical, display_name: 'Bandages', quantity_on_hand: 5 },
    });
    const {
      data: { id: itemId },
    } = (await create.json()) as { data: { id: string } };

    await page.goto(`/inventory/${itemId}`);
    await page.getByRole('button', { name: /remove from inventory/i }).click();
    await page.getByRole('button', { name: /^remove$/i }).click();
    // Click Undo within the window
    await page.getByRole('button', { name: /undo/i }).click();
    await page.waitForTimeout(6000);

    // Item still in list, removed_at still null
    const { data: it } = await sb
      .from('inventory_items')
      .select('removed_at')
      .eq('id', itemId)
      .single();
    expect(it?.removed_at).toBeNull();
  });
});
