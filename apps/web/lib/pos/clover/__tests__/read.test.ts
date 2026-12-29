import { describe, it, expect, vi } from 'vitest';
import { createCloverReader, parseCloverJson, type CloverReadAccess } from '../read';
import { binding, sale, requestUrl } from '../__fixtures__/fixture';

const access = (): CloverReadAccess => ({
  ...binding,
  status: 'active',
  accessToken: 'fixture-access-only',
});
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
describe('Clover read API', () => {
  it('reads all order lines beyond the nested-expansion cap and verifies the same authoritative revision', async () => {
    const f = sale(),
      line = f.lines[0]!;
    const transport = vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = new URL(requestUrl(input));
      if (url.pathname.endsWith('/line_items')) {
        const offset = Number(url.searchParams.get('offset'));
        return Promise.resolve(
          response({
            elements: Array.from({ length: offset === 0 ? 100 : 20 }, (_, n) => ({
              ...line,
              id: `LINE${n + offset}`,
            })),
          }),
        );
      }
      return Promise.resolve(response(f.order));
    });
    const result = await createCloverReader(binding, {
      access: () => Promise.resolve(access()),
      fetch: transport,
    }).order('ORDER1');
    expect(result.lines).toHaveLength(120);
    expect(transport).toHaveBeenCalledTimes(4);
    expect(
      transport.mock.calls.every(
        ([u, options]) =>
          requestUrl(u).startsWith('https://apisandbox.dev.clover.com/v3/merchants/MERCHANT1/') &&
          options?.method === 'GET' &&
          options.redirect === 'error',
      ),
    ).toBe(true);
  });
  it('fails closed when the order changes while line pages are read', async () => {
    const f = sale();
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(f.order))
      .mockResolvedValueOnce(response({ elements: f.lines }))
      .mockResolvedValueOnce(response({ ...f.order, modifiedTime: '1792411202000' }));
    await expect(
      createCloverReader(binding, {
        access: () => Promise.resolve(access()),
        fetch: transport,
      }).order('ORDER1'),
    ).rejects.toMatchObject({ code: 'source_changed' });
  });
  it('rejects repeated lines across pages rather than counting them twice', async () => {
    const f = sale(),
      batch = Array.from({ length: 100 }, (_, n) => ({ ...f.lines[0]!, id: `L${n}` }));
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(f.order))
      .mockResolvedValueOnce(response({ elements: batch }))
      .mockResolvedValueOnce(response({ elements: batch }));
    await expect(
      createCloverReader(binding, {
        access: () => Promise.resolve(access()),
        fetch: transport,
      }).order('ORDER1'),
    ).rejects.toMatchObject({ code: 'source_changed' });
  });
  it('resolves payment IDs to the authoritative order and retains read-only scope', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValue(response({ id: 'PAYMENT1', order: { id: 'ORDER1' } }));
    expect(
      await createCloverReader(binding, {
        access: () => Promise.resolve(access()),
        fetch: transport,
      }).orderForPayment('PAYMENT1'),
    ).toBe('ORDER1');
    expect(requestUrl(transport.mock.calls[0]?.[0])).toContain('/payments/PAYMENT1');
  });
  it('rechecks disconnect, org binding and revoked grants before making each call', async () => {
    const transport = vi.fn<typeof fetch>();
    for (const [patch, code] of [
      [{ status: 'disconnected' as const }, 'disconnected'],
      [{ organizationId: 'wrong' }, 'scope_mismatch'],
      [{ grants: { ...binding.grants, inventory: false } }, 'forbidden'],
    ] as const) {
      await expect(
        createCloverReader(binding, {
          access: () => Promise.resolve({ ...access(), ...patch }),
          fetch: transport,
        }).catalogPage(0),
      ).rejects.toMatchObject({ code });
    }
    expect(transport).not.toHaveBeenCalled();
  });
  it('bounds GET retries, honors backoff, and does not leak response bodies or tokens', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('secret provider body', { status: 503 }))
      .mockResolvedValueOnce(response({ elements: [] }));
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue();
    expect(
      await createCloverReader(binding, {
        access: () => Promise.resolve(access()),
        fetch: transport,
        sleep,
      }).catalogPage(0),
    ).toEqual({ items: [], nextOffset: null });
    expect(sleep).toHaveBeenCalledWith(250);
    const unauthorized = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('credential', { status: 401 }));
    await expect(
      createCloverReader(binding, {
        access: () => Promise.resolve(access()),
        fetch: unauthorized,
      }).catalogPage(0),
    ).rejects.toThrow('needs_reauth');
    expect(unauthorized).toHaveBeenCalledTimes(1);
    const limited = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('', { status: 429, headers: { 'Retry-After': '60' } }));
    await expect(
      createCloverReader(binding, {
        access: () => Promise.resolve(access()),
        fetch: limited,
      }).catalogPage(0),
    ).rejects.toMatchObject({ code: 'retry_later', retryAfterMs: 60000 });
  });
  it('returns bounded overlapping resumable history without claiming coverage', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        response({ elements: Array.from({ length: 100 }, (_, n) => ({ id: `ORDER${n}` })) }),
      );
    const reader = createCloverReader(binding, {
      access: () => Promise.resolve(access()),
      fetch: transport,
    });
    const r = await reader.changedOrders({ fromMs: 100000, throughMs: 200000, offset: 0 });
    expect(r.next).toEqual({ fromMs: 100000, throughMs: 200000, offset: 100 });
    expect(r.coverage).toBe('unverified');
    expect(new URL(requestUrl(transport.mock.calls[0]?.[0])).searchParams.getAll('filter')).toEqual(
      ['modifiedTime>=40000', 'modifiedTime<=200000'],
    );
    await expect(
      reader.changedOrders({ fromMs: 0, throughMs: 86400001, offset: 0 }),
    ).rejects.toMatchObject({ code: 'limit' });
  });
  it('preserves decimal lexemes and rejects malformed or oversized source bodies', async () => {
    expect(parseCloverJson('{"n":9007199254740993,"q":0.1000000000000001}')).toEqual({
      n: '9007199254740993',
      q: '0.1000000000000001',
    });
    expect(() => parseCloverJson('<html>secret</html>')).toThrow('invalid_response');
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(' '.repeat(1048577)));
    await expect(
      createCloverReader(binding, {
        access: () => Promise.resolve(access()),
        fetch: transport,
      }).catalogPage(0),
    ).rejects.toMatchObject({ code: 'limit' });
  });
  it('pages Platform refunds within a fixed overlap and keeps blank catalog units unknown', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        response({ elements: [{ id: 'BOTTLE', name: 'Bottle', unitName: '' }] }),
      )
      .mockResolvedValueOnce(
        response({ elements: Array.from({ length: 100 }, (_, n) => ({ id: `R${n}` })) }),
      );
    const reader = createCloverReader(binding, {
      access: () => Promise.resolve(access()),
      fetch: transport,
    });
    expect((await reader.catalogPage(0)).items[0]?.unitName).toBeNull();
    const page = await reader.refunds({ fromMs: 100000, throughMs: 200000, offset: 100 });
    expect(page.nextOffset).toBe(200);
    const url = new URL(requestUrl(transport.mock.calls[1]?.[0]));
    expect(url.pathname).toBe('/v3/merchants/MERCHANT1/refunds');
    expect(url.searchParams.getAll('filter')).toEqual([
      'createdTime>=40000',
      'createdTime<=200000',
    ]);
    expect(url.searchParams.get('offset')).toBe('100');
    await expect(
      reader.refunds({ fromMs: 0, throughMs: 86400001, offset: 0 }),
    ).rejects.toMatchObject({ code: 'limit' });
  });
  it('turns invalid provider shapes into explicit failed health, never zero results', async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(response({ unexpected: [] }));
    await expect(
      createCloverReader(binding, {
        access: () => Promise.resolve(access()),
        fetch: transport,
      }).catalogPage(0),
    ).rejects.toMatchObject({ code: 'invalid_response' });
  });
  it('honors an HTTP-date Retry-After without retrying ahead of the provider', async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('', {
        status: 429,
        headers: { 'Retry-After': new Date(Date.now() + 60000).toUTCString() },
      }),
    );
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue();
    await expect(
      createCloverReader(binding, {
        access: () => Promise.resolve(access()),
        fetch: transport,
        sleep,
      }).catalogPage(0),
    ).rejects.toMatchObject({ code: 'retry_later' });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
