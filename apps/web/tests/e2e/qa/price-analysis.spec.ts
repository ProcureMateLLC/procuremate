import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type { Database, Json } from '@procuremate/shared-types';
import { QA_ADMIN_EMAIL, QA_PASSWORD } from '../helpers/qa-org';
import { buildVerifiedOffers } from '../../../lib/sourcing/verified-offer';
import {
  confirmedListingFrom,
  confirmedConversion,
} from '../../../lib/sourcing/verified-comparison';

test.skip(process.env.QA_REQUIRE_LOCAL !== '1', 'Requires the owned disposable Supabase runner');
test('stored delivered comparison and original history work in Restock without a paid refresh', async ({
  page,
}) => {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  expect(['localhost', '127.0.0.1']).toContain(new URL(url).hostname);
  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const sb = createClient<Database>(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, options);
  const service = createClient<Database>(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, options);
  const login = await sb.auth.signInWithPassword({ email: QA_ADMIN_EMAIL, password: QA_PASSWORD });
  expect(login.error).toBeNull();
  const user = await sb
    .from('users')
    .select('organization_id')
    .eq('id', login.data.user!.id)
    .single();
  expect(user.error).toBeNull();
  const org = user.data!.organization_id,
    suffix = randomUUID().slice(0, 8),
    name = `Price evidence ${suffix}`;
  const building = await sb.rpc('create_building', { p_name: name });
  expect(building.error).toBeNull();
  const room = await sb.rpc('create_room', { p_name: name, p_location_id: building.data! });
  expect(room.error).toBeNull();
  const vendor = await sb
    .from('vendors')
    .insert({ organization_id: org, name: `Price supplier ${suffix}` })
    .select('id')
    .single();
  expect(vendor.error).toBeNull();
  const productUrl = `https://www.amazon.com/dp/B0${suffix.toUpperCase()}`;
  const selected = await sb.rpc('select_inventory_listing_v1', {
    p_input: {
      version: 'selected-listing-v1',
      title: name,
      brand: 'Local fixture',
      productUrl,
      imageUrl: null,
      packSize: 12,
      unit: 'each',
      packPrice: 10,
      shipping: 0,
      vendorId: vendor.data!.id,
      targetItemId: null,
      confirmExisting: false,
    },
  });
  expect(selected.error).toBeNull();
  const itemId = (selected.data as { id: string }).id;
  const item = await sb
    .from('inventory_items')
    .select('canonical_item_id')
    .eq('id', itemId)
    .single();
  expect(item.error).toBeNull();
  const productId = item.data!.canonical_item_id!;
  expect(
    (
      await sb.rpc('update_inventory_metadata', {
        p_item: itemId,
        p_room_id: room.data!,
        p_reorder_point: 30,
      })
    ).error,
  ).toBeNull();
  const identifier = await sb
    .from('item_identifiers')
    .select('id,selected_listing')
    .eq('organization_id', org)
    .eq('canonical_item_id', productId)
    .not('selected_listing', 'is', null)
    .single();
  expect(identifier.error).toBeNull();
  const listing = confirmedListingFrom(identifier.data!)!;
  // Synthetic external evidence only; normalizer, protected persistence, auth, API and UI are real.
  const observedAt = new Date();
  const result = buildVerifiedOffers(
    {
      organizationId: org,
      productId,
      destinationId: building.data!,
      listing: { retailer: 'amazon', productId: `B0${suffix.toUpperCase()}`, url: productUrl },
      observedAt,
      conversion: confirmedConversion(listing),
    },
    [
      {
        offer_id: suffix,
        seller: { id: 'Fixture seller' },
        price: 1000,
        condition: 'new',
        available: true,
        shipping_options: [{ price: 400, delivery_days: { min: 1, max: 2 } }],
      },
    ],
  );
  expect(result.offers).toHaveLength(1);
  const offer = result.offers[0]!;
  expect(
    (
      await service.rpc('engine_record_price_comparison_v1', {
        p_org: org,
        p_actor: login.data.user!.id,
        p_item: itemId,
        p_identifier: identifier.data!.id,
        p_offer: offer as unknown as Json,
        p_request: {
          organizationId: org,
          productId,
          destinationId: building.data!,
          variant: offer.variant,
          condition: 'new',
          baseUnit: 'each',
          requiredUnits: '13',
          currency: 'USD',
          exponent: 2,
          asOf: observedAt.toISOString(),
          maxAgeSeconds: 3600,
          plan: null,
        },
      })
    ).error,
  ).toBeNull();
  const requests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/price-analysis')) requests.push(request.method());
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`/buy?filter=all&q=${encodeURIComponent(name)}`);
  const main = page.getByRole('main');
  await expect(main.getByRole('button', { name: 'Store details', exact: true })).toBeVisible();
  const opened = page.waitForResponse((response) =>
    response.url().includes(`/${itemId}/price-analysis`),
  );
  await main.getByRole('button', { name: 'Store details', exact: true }).click();
  expect((await opened).status()).toBe(200);
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('heading', { name: 'Delivered price for your quantity' }),
  ).toBeVisible();
  await dialog.getByLabel('Required units').fill('13');
  const changed = page.waitForResponse((response) =>
    response.url().includes('/price-analysis?requiredUnits=13'),
  );
  await dialog.getByRole('button', { name: 'Compare quantity', exact: true }).click();
  expect((await changed).status()).toBe(200);
  await expect(dialog.getByText(/2 packs · 24 each supplied · 11 excess/)).toBeVisible();
  await expect(dialog.getByText('No verified delivered winner')).toBeVisible();
  await expect(dialog.getByText(/Delivered total: Unknown/)).toBeVisible();
  await dialog.getByText(/Observed quote history/).click();
  await expect(dialog.getByRole('table', { name: 'Original observations only' })).toBeVisible();
  await expect(dialog.getByRole('table').getByRole('row')).toHaveCount(2);
  await dialog.getByText(/Seasonal evidence/).click();
  await expect(dialog.getByText(/Customer waiting advice is disabled/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: /Check current prices/ })).toHaveCount(0);
  expect(requests).toEqual(['GET', 'GET']);
  expect(errors).toEqual([]);
  expect(
    (await sb.from('inventory_items').select('quantity_on_hand').eq('id', itemId).single()).data
      ?.quantity_on_hand,
  ).toBe(0);
  // A real reload retains the quote; no hidden mock response restores it.
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.reload();
  await main.getByRole('button', { name: 'Store details', exact: true }).click();
  await expect(page.getByRole('dialog').getByText('No verified delivered winner')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  // DialogContent transitions width on viewport changes. Assert the responsive
  // width has settled before measuring; an immediate bounding box is mid-transition.
  await expect(page.getByRole('dialog')).toHaveCSS('width', '358px');
  await expect(page.getByRole('dialog').getByLabel('Required units')).toBeVisible();
  await dialog.getByLabel('Required units').fill('13');
  const phoneQuantity = page.waitForResponse((response) =>
    response.url().includes('/price-analysis?requiredUnits=13'),
  );
  // The modal body scrolls on a phone; exercise the real control (Playwright
  // scrolls it into view) instead of requiring the whole long form above the fold.
  await dialog.getByRole('button', { name: 'Compare quantity', exact: true }).click();
  expect((await phoneQuantity).status()).toBe(200);
  await expect(dialog.getByText(/2 packs · 24 each supplied · 11 excess/)).toBeVisible();
  await expect(
    page.getByRole('dialog').getByRole('button', { name: 'Compare quantity', exact: true }),
  ).toBeInViewport();
  const bounds = await page.getByRole('dialog').boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
});
