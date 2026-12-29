// Explicit external-only double for the owned browser harness. Never imported
// by application code; real Auth, state, encryption, SQL and routes remain intact.
const target = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://invalid.example');
if (
  process.env.QA_REQUIRE_LOCAL !== '1' ||
  process.env.QA_CLOVER_FIXTURE !== '1' ||
  target.protocol !== 'http:' ||
  !['localhost', '127.0.0.1'].includes(target.hostname)
)
  throw new Error('Owned local Clover fixture required');
const originalFetch = globalThis.fetch;
const observedAt = Date.now() - 1000;
globalThis.fetch = async (input, init) => {
  const url = new URL(
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
  );
  if (!url.hostname.endsWith('clover.com')) return originalFetch(input, init);
  if (url.origin !== 'https://apisandbox.dev.clover.com')
    throw new Error('No real Clover endpoint allowed in browser fixture');
  if (url.pathname === '/oauth/v2/token') {
    const body = JSON.parse(
      typeof init?.body === 'string' ? init.body : await input.clone().text(),
    );
    if (
      body.client_id !== 'local-only-clover-client' ||
      body.client_secret !== 'local-only-clover-secret' ||
      body.code !== 'local-only-clover-code'
    )
      throw new Error('Unexpected Clover token request');
    return Response.json({
      access_token: 'local-only-clover-access',
      refresh_token: 'local-only-clover-refresh',
      access_token_expiration: Math.floor(Date.now() / 1000) + 3600,
      refresh_token_expiration: Math.floor(Date.now() / 1000) + 86400,
    });
  }
  if (init?.method !== 'GET') throw new Error('No Clover mutation in browser fixture');
  const match = /^\/v3\/merchants\/(LOCAL-BROWSER-[A-Za-z0-9-]+)(.*)$/.exec(url.pathname);
  if (!match) throw new Error('Unexpected merchant in Clover fixture');
  const [, merchant, path] = match;
  if (path === '') return Response.json({ id: merchant });
  if (path === '/payments') return Response.json({ elements: [] });
  if (path === '/items')
    return Response.json({
      elements: [
        {
          id: 'UNKNOWN-PACK',
          name: 'Local Clover unknown pack',
          unitName: '',
          modifiedTime: observedAt,
        },
      ],
    });
  if (path === '/item_stocks/UNKNOWN-PACK')
    return Response.json({ item: { id: 'UNKNOWN-PACK' }, quantity: 12, modifiedTime: observedAt });
  if (path === '/refunds') return Response.json({ elements: [{ id: 'REF1' }] });
  if (path === '/refunds/REF1')
    return Response.json({
      id: 'REF1',
      orderRef: { id: 'ORDER1' },
      amount: 100,
      createdTime: observedAt,
    });
  if (path === '/orders') return Response.json({ elements: [{ id: 'ORDER1' }] });
  if (path === '/orders/ORDER1')
    return Response.json({
      id: 'ORDER1',
      merchant: { id: merchant },
      paymentState: 'PAID',
      createdTime: observedAt,
      modifiedTime: observedAt,
      currency: 'USD',
      total: 2500,
    });
  if (path === '/orders/ORDER1/line_items')
    return Response.json({
      elements: [
        {
          id: 'LINE1',
          item: { id: 'BOTTLE' },
          name: 'Local Clover bottles',
          quantitySold: 25,
          unitName: 'bottle',
          modifications: [],
        },
      ],
    });
  throw new Error('Unexpected Clover read in browser fixture');
};
