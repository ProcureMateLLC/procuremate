import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { expect, it } from 'vitest';
import type { Database } from '@procuremate/shared-types';
import { loadItemPhotos } from '@/lib/inventory/item-photo-load';

const url = process.env.SOURCE_TEST_URL,
  anon = process.env.SOURCE_TEST_ANON_KEY,
  key = process.env.SOURCE_TEST_SERVICE_KEY;
if (
  !url ||
  !anon ||
  !key ||
  process.env.SOURCE_TEST_OWNED !== 'true' ||
  new URL(url).protocol !== 'http:' ||
  !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)
)
  throw new Error('Owned local Supabase required; no hosted fallback');
const options = { auth: { persistSession: false, autoRefreshToken: false } };
const service = createClient<Database>(url, key, options);

it('serializes concurrent selections with real Auth, RLS and PostgreSQL, then preserves the reviewed stock identity', async () => {
  const email = `selection-${randomUUID()}@example.test`,
    password = `Local-${randomUUID()}!`;
  const user = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (user.error) throw user.error;
  const org = await service
    .from('organizations')
    .insert({ name: 'Selected product local fixture', vertical: 'other' })
    .select('id')
    .single();
  if (org.error) throw org.error;
  const member = await service.from('users').upsert({
    id: user.data.user.id,
    organization_id: org.data.id,
    email,
    name: 'Selection owner',
    role: 'owner',
  });
  if (member.error) throw member.error;
  const vendor = await service
    .from('vendors')
    .insert({ organization_id: org.data.id, name: 'Target' })
    .select('id')
    .single();
  if (vendor.error) throw vendor.error;
  const sb = createClient<Database>(url!, anon!, options);
  const login = await sb.auth.signInWithPassword({ email, password });
  if (login.error) throw login.error;
  const selection = {
    version: 'selected-listing-v1',
    title: 'Blue USB-C cable, 2m, pack of 12',
    brand: 'Acme',
    productUrl: 'https://www.target.com/p/blue/-/A-12345678',
    imageUrl: 'https://target.scene7.com/is/image/Target/selected-blue',
    packSize: 12,
    unit: 'each',
    packPrice: 24,
    shipping: null,
    targetItemId: null,
    confirmExisting: false,
    vendorId: vendor.data.id,
  };
  // Independent requests race the advisory lock in the actual protected writer.
  const replies = await Promise.all(
    Array.from({ length: 6 }, () => sb.rpc('select_inventory_listing_v1', { p_input: selection })),
  );
  for (const reply of replies) expect(reply.error).toBeNull();
  expect(new Set(replies.map((r) => JSON.stringify(r.data))).size).toBe(1);
  const rows = await sb
    .from('inventory_items')
    .select('id,canonical_item_id,quantity_on_hand')
    .eq('organization_id', org.data.id);
  expect(rows.error).toBeNull();
  expect(rows.data).toHaveLength(1);
  expect(rows.data?.[0]?.quantity_on_hand).toBe(0);
  const item = rows.data![0]!;
  expect((await loadItemPhotos(sb, org.data.id, [item])).get(item.id)).toBe(selection.imageUrl);
  const prices = await sb
    .from('vendor_prices')
    .select('id')
    .eq('organization_id', org.data.id)
    .eq('inventory_item_id', item.id);
  expect(prices.error).toBeNull();
  expect(prices.data).toHaveLength(0);
  const updated = await sb.rpc('update_inventory_metadata', {
    p_item: item.id,
    p_display_name: 'Front desk blue cables',
  });
  expect(updated.error).toBeNull();
  const replay = await sb.rpc('select_inventory_listing_v1', { p_input: selection });
  expect(replay.error).toBeNull();
  expect(replay.data).toMatchObject({
    id: item.id,
    display_name: 'Front desk blue cables',
    quantity_on_hand: 0,
  });
  const red = await sb.rpc('select_inventory_listing_v1', {
    p_input: {
      ...selection,
      title: 'Red USB-C cable, 3m, pack of 12',
      productUrl: 'https://www.target.com/p/red/-/A-12345679',
    },
  });
  expect(red.error).toBeNull();
  expect(red.data).not.toEqual(replay.data);
  const conflict = await sb.rpc('select_inventory_listing_v1', {
    p_input: { ...selection, packSize: 1 },
  });
  expect(conflict.error?.code).toBe('23505');
  const worker = await service.rpc('select_inventory_listing_v1', { p_input: selection });
  expect(worker.error?.code).toBe('42501');
  const changes = await sb
    .from('inventory_changes')
    .select('id')
    .eq('organization_id', org.data.id);
  expect(changes.error).toBeNull();
  expect(changes.data).toHaveLength(0);
  await sb.auth.signOut();
});
