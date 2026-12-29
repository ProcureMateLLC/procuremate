import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';

// Node's native parser canonicalizes IPv6, including IPv4-mapped addresses. An
// IPv4 subnet also matches its mapped IPv6 form; no textual IP parsing is used.
const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 32], // Teredo
  ['2001:2::', 48], // benchmarking
  ['2001:10::', 28], // ORCHID
  ['2001:20::', 28],
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 embeds an IPv4 destination
  ['3ffe::', 16],
] as const)
  blocked.addSubnet(address, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
globalV6.addSubnet('::ffff:0:0', 96, 'ipv6');

function isPublicIp(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  // This excludes local, compatible-v4, NAT64, link-local and multicast ranges.
  return family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function hostname(url: URL): string {
  return url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

export function publicUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  const host = hostname(url);
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    (isIP(host) !== 0 && !isPublicIp(host))
  )
    return null;
  return url;
}

/** One GET to a vetted address. The caller handles and revalidates redirects. */
export async function requestPublicUrl(
  url: URL,
  init: { headers?: Record<string, string>; signal?: AbortSignal },
): Promise<Response | null> {
  if (!publicUrl(url.toString())) return null;
  const host = hostname(url);
  const connect = async () => {
    const family = isIP(host);
    const addresses = family ? [{ address: host, family }] : await lookup(host, { all: true });
    const address = addresses[0];
    if (!address || !addresses.every((candidate) => isPublicIp(candidate.address))) return null;
    init.signal?.throwIfAborted();

    return new Promise<Response>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
        {
          protocol: url.protocol,
          // The socket receives the numeric address, not a hostname that DNS can
          // change after our check. Host and TLS certificate validation retain
          // the requested site's identity. Never share a previously pooled socket.
          hostname: address.address,
          port: url.port || undefined,
          ...(url.protocol === 'https:' && !family ? { servername: host } : {}),
          method: 'GET',
          path: url.pathname + url.search,
          headers: { ...init.headers, host: url.host, 'accept-encoding': 'identity' },
          agent: false,
          signal: init.signal,
        },
        (response) => {
          const headers = new Headers();
          for (const [key, value] of Object.entries(response.headers)) {
            if (value !== undefined)
              headers.set(key, Array.isArray(value) ? value.join(', ') : value);
          }
          const encoding = headers.get('content-encoding');
          const status = response.statusCode ?? 502;
          if ((encoding && encoding !== 'identity') || status < 200 || status > 599) {
            response.destroy();
            reject(new Error('Unsupported image source response'));
            return;
          }
          const bodyless = [204, 205, 304].includes(status);
          if (bodyless) response.resume();
          resolve(
            new Response(
              bodyless ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>),
              { status, headers },
            ),
          );
        },
      );
      request.on('error', reject);
      request.end();
    });
  };

  // DNS itself has no AbortSignal API. Race it as well as the socket so a stalled
  // resolver cannot hold every coalesced product-card request open indefinitely.
  const signal = init.signal;
  if (!signal) return connect();
  signal.throwIfAborted();
  return new Promise<Response | null>((resolve, reject) => {
    const abort = () =>
      reject(signal.reason instanceof Error ? signal.reason : new Error('Image request aborted'));
    signal.addEventListener('abort', abort, { once: true });
    void connect()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}
