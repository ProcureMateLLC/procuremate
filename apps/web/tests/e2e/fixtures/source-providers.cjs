// Next 15 serializes NODE_OPTIONS by option name, retaining only the last
// repeated --require. One preload must install all selected external doubles.
const target = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://invalid.example');
if (
  process.env.QA_REQUIRE_LOCAL !== '1' ||
  target.protocol !== 'http:' ||
  !['localhost', '127.0.0.1'].includes(target.hostname)
)
  throw Error('Source fixtures require the owned local backend');

const original = globalThis.fetch;
const providerHosts = new Set([
  'oauth2.googleapis.com',
  'gmail.googleapis.com',
  'www.googleapis.com',
  'accounts.google.com',
  'api.anthropic.com',
]);
// A missing fixture is a test failure, never a request with synthetic credentials
// to a real provider. Local Auth/REST/Storage continue through the real transport.
globalThis.fetch = async (input, init) => {
  const url = new URL(
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
  );
  if (
    providerHosts.has(url.hostname) ||
    ['clover.com', 'squareup.com', 'squareupsandbox.com'].some(
      (host) => url.hostname === host || url.hostname.endsWith(`.${host}`),
    )
  )
    throw Error('Unmatched source-provider request in local fixture');
  return original(input, init);
};
if (process.env.QA_GMAIL_FIXTURE === '1') require('./gmail-provider.cjs');
if (process.env.QA_CLOVER_FIXTURE === '1') require('./clover-provider.cjs');
if (process.env.QA_SQUARE_FIXTURE === '1') require('./square-provider.cjs');
