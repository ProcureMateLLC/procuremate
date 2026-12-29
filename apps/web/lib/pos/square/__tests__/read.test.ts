import { describe, it, expect, vi } from 'vitest';
import { createSquareReader } from '../read';
import { binding, access, sale, requestUrl } from '../__fixtures__/fixture';
import { SQUARE_API_VERSION } from '../contracts';
const window = { from: '2026-10-25T00:00:00Z', through: '2026-10-25T12:00:00Z' };
function json(value: unknown) {
  return new Response(JSON.stringify(value));
}
describe('Square bounded read-only client', () => {
  it('pins official host/version, keeps huge money and traverses payment to authoritative order', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockImplementation((input) =>
        Promise.resolve(
          requestUrl(input).includes('/payments/')
            ? json({ payment: { id: 'PAY1', location_id: 'LOCATION1', order_id: 'ORDER1' } })
            : new Response(
                JSON.stringify({ order: sale() }).replace('"9007199254740993"', '9007199254740993'),
              ),
        ),
      );
    const reader = createSquareReader(binding, { access, fetch: transport });
    const order = await reader.order(await reader.orderForPayment('PAY1'));
    expect(order.total_money?.amount).toBe('9007199254740993');
    for (const [input, options] of transport.mock.calls) {
      expect(new URL(requestUrl(input)).origin).toBe('https://connect.squareupsandbox.com');
      expect(options?.method).toBe('GET');
      expect(options?.redirect).toBe('error');
      expect(new Headers(options?.headers).get('Square-Version')).toBe(SQUARE_API_VERSION);
    }
  });
  it('rechecks org, merchant, location authorization, scopes and disconnect before dispatch', async () => {
    for (const patch of [
      { organizationId: 'wrong' },
      { merchantId: 'wrong' },
      { connectionId: 'wrong' },
      { environment: 'production' as const },
      { locationIds: [] },
      { scopes: [] },
      { status: 'disconnected' as const },
      { accessToken: '' },
    ]) {
      const transport = vi.fn<typeof fetch>();
      const reader = createSquareReader(binding, {
        access: async () => ({ ...(await access()), ...patch }),
        fetch: transport,
      });
      await expect(reader.order('ORDER1')).rejects.toThrow();
      expect(transport).not.toHaveBeenCalled();
    }
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValue(json({ order: { ...sale(), location_id: 'OTHER' } }));
    await expect(
      createSquareReader(binding, { access, fetch: transport }).order('ORDER1'),
    ).rejects.toThrow('scope_mismatch');
  });
  it('uses documented POST read with original query and connection-bound cursor on every page', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({ order_entries: [{ order_id: 'ORDER1', location_id: 'LOCATION1' }], cursor: 'next' }),
      )
      .mockResolvedValueOnce(json({ order_entries: [] }));
    const reader = createSquareReader(binding, { access, fetch: transport }),
      first = await reader.changedOrders(window);
    expect(first.coverage).toBe('unverified');
    await expect(
      reader.changedOrders({ ...window, through: '2026-10-25T11:00:00Z' }, first.next),
    ).rejects.toThrow('scope_mismatch');
    await expect(
      createSquareReader(
        { ...binding, connectionId: '00000000-0000-4000-8000-000000000009' },
        { access, fetch: transport },
      ).changedOrders(window, first.next),
    ).rejects.toThrow('scope_mismatch');
    const last = await reader.changedOrders(window, first.next);
    expect(last.next).toBeNull();
    const bodies = transport.mock.calls.map(
      ([, o]) => JSON.parse(o?.body as string) as Record<string, unknown>,
    );
    expect(bodies[1]).toEqual({ ...bodies[0], cursor: 'next' });
    expect(bodies[0]?.query).toEqual({
      filter: {
        date_time_filter: {
          updated_at: { start_at: '2026-10-24T23:59:00.000Z', end_at: window.through },
        },
      },
      sort: { sort_field: 'UPDATED_AT', sort_order: 'ASC' },
    });
    expect(
      transport.mock.calls.every(
        ([input, o]) =>
          new URL(requestUrl(input)).pathname === '/v2/orders/search' && o?.method === 'POST',
      ),
    ).toBe(true);
  });
  it('rejects cursor loops, invalid responses, API errors with partial data and unbounded windows', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(json({ cursor: 'same', order_entries: [] })));
    const reader = createSquareReader(binding, { access, fetch: transport }),
      first = await reader.changedOrders(window);
    await expect(reader.changedOrders(window, first.next)).rejects.toThrow('source_changed');
    await expect(
      reader.changedOrders({ from: window.from, through: '2026-10-30T00:00:00Z' }),
    ).rejects.toThrow('limit');
    for (const response of [
      new Response('{invalid'),
      json({ order: sale(), errors: [{ code: 'INTERNAL_SERVER_ERROR' }] }),
      json({ order: { ...sale(), id: 'OTHER' } }),
    ]) {
      await expect(
        createSquareReader(binding, {
          access,
          fetch: vi.fn<typeof fetch>().mockResolvedValue(response),
        }).order('ORDER1'),
      ).rejects.toThrow();
    }
  });
  it('pages all count states, preserves unknown absence and permits repeat reads', async () => {
    let page = 0;
    const transport = vi.fn<typeof fetch>().mockImplementation(() =>
      Promise.resolve(
        ++page % 2 === 1
          ? json({
              counts: [
                {
                  catalog_object_id: 'CABLE1M',
                  location_id: 'LOCATION1',
                  state: 'SOLD',
                  quantity: '8',
                },
              ],
              cursor: 'count2',
            })
          : json({
              counts: [
                {
                  catalog_object_id: 'CABLE1M',
                  location_id: 'LOCATION1',
                  state: 'IN_STOCK',
                  quantity: '-2.5',
                  calculated_at: '2026-10-25T12:00:00Z',
                },
              ],
            }),
      ),
    );
    const reader = createSquareReader(binding, { access, fetch: transport });
    expect((await reader.count('CABLE1M', 'LOCATION1'))?.quantity).toBe('-2.5');
    expect((await reader.count('CABLE1M', 'LOCATION1'))?.quantity).toBe('-2.5');
    expect(
      transport.mock.calls.every(
        ([u]) => new URL(requestUrl(u)).searchParams.get('location_ids') === 'LOCATION1',
      ),
    ).toBe(true);
    expect(
      await createSquareReader(binding, {
        access,
        fetch: vi.fn<typeof fetch>().mockResolvedValue(json({ counts: [] })),
      }).count('CABLE1M', 'LOCATION1'),
    ).toBeNull();
  });
  it('refuses ambiguous multiple current counts and repeated count pages', async () => {
    const count = {
      catalog_object_id: 'CABLE1M',
      location_id: 'LOCATION1',
      state: 'IN_STOCK',
      quantity: '3',
    };
    for (const transport of [
      vi.fn<typeof fetch>().mockResolvedValue(json({ counts: [count, count] })),
      vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(json({ cursor: 'same' }))),
    ])
      await expect(
        createSquareReader(binding, { access, fetch: transport }).count('CABLE1M', 'LOCATION1'),
      ).rejects.toThrow('source_changed');
  });
  it('reads exact historical catalog version and explicitly lists variations only', async () => {
    const object = {
      id: 'CABLE1M',
      type: 'ITEM_VARIATION',
      version: '1770000000000',
      item_variation_data: { item_id: 'FAMILY', name: '1 metre' },
    };
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ object }))
      .mockResolvedValueOnce(json({ objects: [object] }));
    const reader = createSquareReader(binding, { access, fetch: transport });
    expect((await reader.catalogVariation('CABLE1M', '1770000000000')).id).toBe('CABLE1M');
    expect((await reader.catalogPage()).objects).toHaveLength(1);
    expect(requestUrl(transport.mock.calls[0]?.[0])).toContain('catalog_version=1770000000000');
    expect(requestUrl(transport.mock.calls[1]?.[0])).toContain('types=ITEM_VARIATION');
  });
  it('verifies merchant locations and explicit return/refund endpoint identity', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({ locations: [{ id: 'LOCATION1', merchant_id: 'MERCHANT1', status: 'ACTIVE' }] }),
      )
      .mockResolvedValueOnce(
        json({
          refund: {
            id: 'REF1',
            location_id: 'LOCATION1',
            status: 'COMPLETED',
            amount_money: { amount: '123', currency: 'USD' },
          },
        }),
      )
      .mockResolvedValueOnce(
        json({
          adjustment: {
            id: 'ADJ1',
            catalog_object_id: 'CABLE1M',
            catalog_object_type: 'ITEM_VARIATION',
            location_id: 'LOCATION1',
            from_state: 'SOLD',
            to_state: 'IN_STOCK',
            quantity: '1',
          },
        }),
      );
    const reader = createSquareReader(binding, { access, fetch: transport });
    expect(await reader.locations()).toHaveLength(1);
    expect((await reader.refund('REF1')).id).toBe('REF1');
    expect((await reader.returnAdjustment('ADJ1')).quantity).toBe('1');
    expect(transport.mock.calls.every(([, o]) => o?.method === 'GET')).toBe(true);
  });
  it('honors bounded backoff, Retry-After and never retries revoked auth', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined),
      transport = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(json({ order: sale() }));
    await createSquareReader(binding, { access, fetch: transport, sleep }).order('ORDER1');
    expect(sleep).toHaveBeenCalledWith(250);
    for (const status of [401, 403]) {
      const f = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status }));
      await expect(
        createSquareReader(binding, { access, fetch: f }).order('ORDER1'),
      ).rejects.toThrow(status === 401 ? 'needs_reauth' : 'forbidden');
      expect(f).toHaveBeenCalledTimes(1);
    }
    const f = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('', {
        status: 429,
        headers: { 'Retry-After': 'Sun, 25 Oct 2026 12:00:05 GMT' },
      }),
    );
    await expect(
      createSquareReader(binding, {
        access,
        fetch: f,
        now: () => Date.parse('2026-10-25T12:00:00Z'),
      }).order('ORDER1'),
    ).rejects.toMatchObject({ code: 'retry_later', retryAfterMs: 5000 });
  });
  it('enforces byte and request budgets without passing provider text to errors', async () => {
    const oversized = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('secret'.repeat(200000)));
    await expect(
      createSquareReader(binding, { access, fetch: oversized }).order('ORDER1'),
    ).rejects.toThrow('limit');
    const f = vi
        .fn<typeof fetch>()
        .mockImplementation(() => Promise.resolve(json({ order: sale() }))),
      reader = createSquareReader(binding, { access, fetch: f });
    for (let i = 0; i < 100; i++) await reader.order('ORDER1');
    await expect(reader.order('ORDER1')).rejects.toThrow('limit');
    expect(f).toHaveBeenCalledTimes(100);
  });
});
