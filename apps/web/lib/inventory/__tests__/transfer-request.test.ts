import { describe, expect, it, vi, afterEach } from 'vitest';
import { requestTransfer, TransferNetworkError } from '../transfer-request';

const req = { fromItemId: 'item-1', toRoomId: 'room-2', quantity: 6 };

function mockFetch(impl: () => Promise<Response> | Response) {
  vi.stubGlobal('fetch', vi.fn(impl));
}

afterEach(() => vi.unstubAllGlobals());

describe('requestTransfer', () => {
  it('posts the move to the item being debited, not the receiving room', async () => {
    mockFetch(() => Response.json({ ok: true, data: {} }));
    await requestTransfer(req);
    const [url, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      { body: string },
    ];
    expect(url).toBe('/api/inventory/item-1/transfer');
    expect(JSON.parse(init.body)).toEqual({ to_location_id: 'room-2', quantity: 6 });
  });

  it('returns the server refusal so the surface can say why', async () => {
    mockFetch(() =>
      Response.json({ ok: false, error: { message: 'Not enough on hand' } }, { status: 422 }),
    );
    expect(await requestTransfer(req)).toEqual({ ok: false, message: 'Not enough on hand' });
  });

  it('falls back to plain copy when a refusal carries no message', async () => {
    mockFetch(() => new Response('nope', { status: 500 }));
    expect(await requestTransfer(req)).toEqual({
      ok: false,
      message: 'Could not move — please try again',
    });
  });

  it('throws TransferNetworkError when the call never completes', async () => {
    // The caller has to tell "the server said no" from "we never heard back".
    // A transport failure gets its own error type so surfaces can toast "check
    // your connection" WITHOUT reporting it to Sentry — Safari's
    // "TypeError: Load failed" on a dropped connection is unactionable noise
    // (PM-455), while any other throw still is an app bug worth reporting.
    const cause = new TypeError('Load failed');
    mockFetch(() => Promise.reject(cause));
    const err = await requestTransfer(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransferNetworkError);
    expect((err as TransferNetworkError).cause).toBe(cause);
  });

  it('treats an unreadable success body as a refusal, not a network error', async () => {
    // Only the fetch call itself is wrapped. A body that will not parse is
    // already handled (`json().catch(() => null)`), so it takes the refusal
    // path rather than throwing — the caller shows the message and nothing
    // reaches Sentry either way.
    mockFetch(() => new Response('not json', { status: 200 }));
    expect(await requestTransfer(req)).toEqual({
      ok: false,
      message: 'Could not move — please try again',
    });
  });

  it('wraps an aborted request as a network error too', async () => {
    // A cancelled request never reached the server either, so it belongs in the
    // "check your connection" bucket rather than in Sentry.
    const abort = new DOMException('The user aborted a request.', 'AbortError');
    mockFetch(() => Promise.reject(abort));
    const err = await requestTransfer(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransferNetworkError);
    expect((err as TransferNetworkError).cause).toBe(abort);
  });
});
