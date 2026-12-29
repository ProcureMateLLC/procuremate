import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup: h.lookup }));
vi.mock('node:http', () => ({ request: h.request }));
vi.mock('node:https', () => ({ request: h.request }));

import { publicUrl, requestPublicUrl } from '../public-http';

beforeEach(() => {
  vi.clearAllMocks();
  h.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  h.request.mockImplementation((_options, receive: (response: Readable) => void) => {
    const request = new EventEmitter() as EventEmitter & { end: () => void };
    request.end = () => {
      const response = Object.assign(Readable.from([Buffer.from('image')]), {
        statusCode: 200,
        headers: { 'content-type': 'image/png' },
      });
      receive(response);
    };
    return request;
  });
});

describe('public image HTTP boundary', () => {
  it.each([
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://[::7f00:1]/',
    'http://[64:ff9b::7f00:1]/',
    'http://[fec0::1]/',
    'http://[2002:7f00:1::]/',
    'http://100.64.0.1/',
    'http://198.19.0.1/',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://localhost./',
    'https://user:password@shop.example/',
  ])('refuses an unsafe URL before DNS or a socket: %s', (url) => {
    expect(publicUrl(url)).toBeNull();
    expect(h.lookup).not.toHaveBeenCalled();
    expect(h.request).not.toHaveBeenCalled();
  });

  it.each(['::ffff:7f00:1', '::ffff:10.0.0.1', '100.64.0.1', 'fec0::1'])(
    'rejects unsafe DNS answers even beside a public answer: %s',
    async (address) => {
      h.lookup.mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address, family: address.includes(':') ? 6 : 4 },
      ]);
      expect(await requestPublicUrl(new URL('https://shop.example/'), {})).toBeNull();
      expect(h.request).not.toHaveBeenCalled();
    },
  );

  it('connects to the vetted numeric address while retaining Host and TLS identity', async () => {
    const response = await requestPublicUrl(new URL('https://shop.example:8443/p/1?size=2'), {
      headers: { referer: 'https://retailer.example' },
    });
    expect(h.lookup).toHaveBeenCalledTimes(1);
    expect(h.request).toHaveBeenCalledWith(
      expect.objectContaining({
        hostname: '93.184.216.34',
        port: '8443',
        servername: 'shop.example',
        path: '/p/1?size=2',
        agent: false,
        headers: expect.objectContaining({
          host: 'shop.example:8443',
          referer: 'https://retailer.example',
        }),
      }),
      expect.any(Function),
    );
    expect(await response?.text()).toBe('image');
  });

  it.each(['https://[2001:4860:4860::8888]/', 'https://[::ffff:93.184.216.34]/'])(
    'allows a public IPv6 literal without another lookup: %s',
    async (url) => {
      expect((await requestPublicUrl(new URL(url), {}))?.status).toBe(200);
      expect(h.lookup).not.toHaveBeenCalled();
      expect(h.request).toHaveBeenCalledTimes(1);
    },
  );

  it('abandons a hanging DNS lookup when the request times out', async () => {
    h.lookup.mockReturnValue(new Promise(() => undefined));
    const controller = new AbortController();
    const pending = requestPublicUrl(new URL('https://shop.example/'), {
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(h.request).not.toHaveBeenCalled();
  });
});
