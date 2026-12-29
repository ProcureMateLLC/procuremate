// Only external Square HTTP is doubled. Auth, SQL, routes and UI remain real.
const target = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://invalid.example');
if (
  process.env.QA_REQUIRE_LOCAL !== '1' ||
  process.env.QA_SQUARE_FIXTURE !== '1' ||
  target.protocol !== 'http:' ||
  !['localhost', '127.0.0.1'].includes(target.hostname)
)
  throw Error('Owned local Square fixture required');
const original = globalThis.fetch,
  at = new Date(Date.now() - 1000).toISOString();
globalThis.fetch = async (input, init) => {
  const u = new URL(
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
  );
  if (!u.hostname.endsWith('squareup.com') && !u.hostname.endsWith('squareupsandbox.com'))
    return original(input, init);
  if (u.origin !== 'https://connect.squareupsandbox.com')
    throw Error('Real Square endpoint prohibited in fixture');
  const headers = new Headers(init?.headers);
  if (headers.get('Square-Version') !== '2026-09-16') throw Error('Wrong Square version');
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (u.pathname === '/oauth2/token') {
    if (
      body.client_id !== 'local-only-square-client' ||
      body.client_secret !== 'local-only-square-secret' ||
      !/^LOCAL-SQUARE-[A-Za-z0-9-]+$/.test(body.code)
    )
      throw Error('Unexpected local authorization');
    return Response.json({
      access_token: `local-square-access:${body.code}`,
      refresh_token: `local-square-refresh:${body.code}`,
      token_type: 'bearer',
      merchant_id: body.code,
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    });
  }
  if (u.pathname === '/oauth2/revoke') {
    if (
      headers.get('Authorization') !== 'Client local-only-square-secret' ||
      body.revoke_only_access_token !== false
    )
      throw Error('Unexpected revoke');
    return Response.json({ success: true });
  }
  const merchant = headers.get('Authorization')?.replace('Bearer local-square-access:', '');
  if (!/^LOCAL-SQUARE-[A-Za-z0-9-]+$/.test(merchant || '')) throw Error('Unknown local merchant');
  if (u.pathname === '/oauth2/token/status')
    return Response.json({
      client_id: 'local-only-square-client',
      merchant_id: merchant,
      scopes: [
        'ORDERS_READ',
        'PAYMENTS_READ',
        'ITEMS_READ',
        'INVENTORY_READ',
        'MERCHANT_PROFILE_READ',
      ],
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    });
  if (u.pathname === '/v2/locations')
    return Response.json({
      locations: [{ id: 'LOCATION1', merchant_id: merchant, status: 'ACTIVE' }],
    });
  if (u.pathname === '/v2/orders/search')
    return Response.json({ order_entries: [{ order_id: 'ORDER1', location_id: 'LOCATION1' }] });
  if (u.pathname === '/v2/inventory/changes/batch-retrieve') return Response.json({ changes: [] });
  if (init?.method !== 'GET') throw Error('No provider writes in Square fixture');
  if (u.pathname === '/v2/orders/ORDER1')
    return Response.json({
      order: {
        id: 'ORDER1',
        location_id: 'LOCATION1',
        state: 'COMPLETED',
        version: 1,
        closed_at: at,
        updated_at: at,
        line_items: [
          {
            uid: 'LINE',
            catalog_object_id: 'BOTTLE',
            catalog_version: 1,
            quantity: '25',
            name: 'Local Square bottles',
          },
        ],
      },
    });
  if (u.pathname === '/v2/refunds')
    return Response.json({
      refunds: [
        {
          id: 'REFUND1',
          location_id: 'LOCATION1',
          status: 'COMPLETED',
          amount_money: { amount: 100, currency: 'USD' },
          created_at: at,
        },
      ],
    });
  if (u.pathname === '/v2/refunds/REFUND1')
    return Response.json({
      refund: {
        id: 'REFUND1',
        location_id: 'LOCATION1',
        status: 'COMPLETED',
        amount_money: { amount: 100, currency: 'USD' },
        created_at: at,
      },
    });
  if (u.pathname === '/v2/catalog/list')
    return Response.json({
      objects: [
        {
          id: 'UNKNOWN-PACK',
          type: 'ITEM_VARIATION',
          version: 1,
          item_variation_data: { name: 'Local Square unknown pack' },
        },
      ],
    });
  if (u.pathname === '/v2/inventory/UNKNOWN-PACK')
    return Response.json({
      counts: [
        {
          catalog_object_id: 'UNKNOWN-PACK',
          location_id: 'LOCATION1',
          state: 'IN_STOCK',
          quantity: '12',
          calculated_at: at,
        },
      ],
    });
  throw Error('Unexpected Square fixture read');
};
