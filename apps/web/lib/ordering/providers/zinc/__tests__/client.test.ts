import { afterEach, describe, expect, it, vi } from 'vitest';
import { zincRequest } from '../client';
import {
  ProviderAuthError,
  ProviderRejectedError,
  ProviderTransientError,
} from '@/lib/ordering/provider';

const KEY = 'zn_test_abcdefghijklmnop';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('zincRequest', () => {
  it('sends a bearer token and returns the parsed body', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(201, { id: 'ord_1', status: 'pending' }));

    const res = await zincRequest<{ id: string }>('/orders', {
      method: 'POST',
      body: { max_price: 100 },
      apiKey: KEY,
    });

    expect(res.id).toBe('ord_1');
    const call = fetchSpy.mock.calls[0]!;
    expect(call[0]).toBe('https://api.zinc.com/orders');
    expect((call[1]?.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
  });

  it('maps 401 to a permanent auth error and does not retry', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        jsonResponse(401, { error: { code: 'unauthorized', message: 'bad key' } }),
      );

    await expect(zincRequest('/orders', { method: 'GET', apiKey: KEY })).rejects.toBeInstanceOf(
      ProviderAuthError,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('maps 422 to a rejection carrying the provider code, without retrying', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        jsonResponse(422, { error: { code: 'invalid_shipping_address', message: 'Bad address' } }),
      );

    const err = await zincRequest('/orders', { method: 'POST', apiKey: KEY }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ProviderRejectedError);
    expect((err as ProviderRejectedError).code).toBe('invalid_shipping_address');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('retries a 503 and succeeds on a later attempt', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(503, { message: 'upstream' }))
      .mockResolvedValueOnce(jsonResponse(200, { id: 'ord_2' }));

    const res = await zincRequest<{ id: string }>('/orders/ord_2', { method: 'GET', apiKey: KEY });
    expect(res.id).toBe('ord_2');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('gives up after the retry budget and throws a transient error', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(500, {}));

    await expect(zincRequest('/orders', { method: 'GET', apiKey: KEY })).rejects.toBeInstanceOf(
      ProviderTransientError,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('retries a network failure and surfaces it as transient', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));

    await expect(zincRequest('/orders', { method: 'GET', apiKey: KEY })).rejects.toBeInstanceOf(
      ProviderTransientError,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('treats a 204 as success rather than a truncated reply to retry', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));

    await expect(
      zincRequest('/managed-accounts/zn_acct_1', { method: 'DELETE', apiKey: KEY }),
    ).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('reads the code and message from Zinc’s nested error envelope, with a safe fallback', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse(422, { unexpected: true }));
    const err = await zincRequest('/orders', { method: 'POST', apiKey: KEY }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ProviderRejectedError);
    expect((err as ProviderRejectedError).code).toBe('http_422');
    expect((err as ProviderRejectedError).message).toBe('Zinc rejected the request (422)');
  });

  it('keeps the Product API’s bare `detail` sentence as the message (PM-654)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(402, { detail: 'Insufficient wallet balance for data API call' }),
    );
    const err = await zincRequest('/products/search?query=x&retailer=amazon', {
      method: 'GET',
      apiKey: KEY,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderRejectedError);
    expect((err as ProviderRejectedError).code).toBe('http_402');
    expect((err as ProviderRejectedError).message).toBe(
      'Insufficient wallet balance for data API call',
    );
  });

  it('surfaces a 409 duplicate as a rejection with the already_exists code', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(409, {
        error: { code: 'already_exists', message: 'duplicate idempotency_key' },
      }),
    );

    const err = await zincRequest('/orders', { method: 'POST', apiKey: KEY }).catch(
      (e: unknown) => e,
    );
    expect((err as ProviderRejectedError).code).toBe('already_exists');
    expect((err as ProviderRejectedError).message).toBe('duplicate idempotency_key');
  });
});
