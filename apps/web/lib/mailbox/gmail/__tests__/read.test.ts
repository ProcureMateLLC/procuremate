import { describe, it, expect, vi } from 'vitest';
import { createGmailReader } from '../read';
import { GmailError } from '../contracts';
import { readerFixture, scope } from './mail-fixture';
import { now } from './fixture';

describe('Gmail readonly provider requests', () => {
  it('uses fixed host, selected folders, epoch bounds and exact opaque pagination', async () => {
    const f = readerFixture(() => ({ messages: [{ id: 'mail1' }], nextPageToken: 'page+/=?' }));
    const result = await f.reader.list(now - 86400000, now, 'inbox', null);
    await f.reader.list(now - 86400000, now, 'inbox', result.nextPageToken!);
    const [request, options] = f.fetcher.mock.calls[1]!;
    const url = request as URL;
    expect(url.origin).toBe('https://gmail.googleapis.com');
    expect(url.searchParams.get('pageToken')).toBe('page+/=?');
    expect(url.searchParams.get('labelIds')).toBe('INBOX');
    expect(url.searchParams.get('q')).toContain('subject:invoice');
    expect(url.searchParams.get('q')).toContain(`after:${Math.floor((now - 86400000) / 1000) - 1}`);
    expect(options).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' });
    expect(f.access).toHaveBeenCalledTimes(2);
  });
  it('rechecks access on retry and follows Retry-After without exposing errors', async () => {
    let requests = 0;
    const f = readerFixture(() =>
      ++requests === 1
        ? new Response('private', { status: 429, headers: { 'retry-after': '2' } })
        : { emailAddress: scope.binding.mailbox, historyId: '9007199254740993' },
    );
    expect((await f.reader.profile()).historyId).toBe('9007199254740993');
    expect(f.sleep).toHaveBeenCalledWith(2000);
    expect(f.access).toHaveBeenCalledTimes(2);
  });
  it.each([
    [404, 'missing'],
    [401, 'needs_reauth'],
    [403, 'forbidden'],
    [503, 'unavailable'],
  ] as const)('keeps HTTP%s distinct', async (status, code) => {
    const f = readerFixture(() => new Response('do not log body', { status }));
    await expect(f.reader.history('10', null)).rejects.toMatchObject({ code, message: code });
  });
  it('does not turn transient credential-store failures into revoked access', async () => {
    const f = readerFixture();
    f.access.mockRejectedValue(new GmailError('unavailable'));
    await expect(f.reader.metadata('mail1')).rejects.toMatchObject({ code: 'unavailable' });
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it('bounds response bytes, request count, dates and long provider retry delays', async () => {
    const huge = readerFixture(() => new Response('x'.repeat(1048577)));
    await expect(huge.reader.profile()).rejects.toMatchObject({ code: 'limit' });
    const f = readerFixture(() => ({ emailAddress: scope.binding.mailbox, historyId: '1' }));
    const reader = createGmailReader(scope.binding, f.access, { fetch: f.fetcher, maxRequests: 1 });
    await reader.profile();
    await expect(reader.profile()).rejects.toMatchObject({ code: 'limit' });
    await expect(reader.list(0, now, 'inbox', null)).rejects.toMatchObject({ code: 'limit' });
    const delayed = readerFixture(
      () => new Response('', { status: 429, headers: { 'retry-after': '300' } }),
    );
    await expect(delayed.reader.profile()).rejects.toMatchObject({ code: 'unavailable' });
    expect(delayed.sleep).not.toHaveBeenCalled();
  });
  it('encodes long opaque attachment IDs as one path segment, never an external URL', async () => {
    const f = readerFixture(() => ({ size: 0, data: '' }));
    await f.reader.attachment('mail1', 'https://bad.example/' + 'a'.repeat(500));
    const url = f.fetcher.mock.calls[0]?.[0] as URL;
    expect(url.host).toBe('gmail.googleapis.com');
    expect(url.pathname).toContain('https%3A%2F%2Fbad.example%2F');
    expect(() => f.reader.attachment('mail1', '..')).toThrow('invalid_response');
  });
  it('refuses malformed pages instead of treating failure as no messages', async () => {
    const f = readerFixture(() => ({ messages: [{ id: 5 }] }));
    await expect(f.reader.list(now - 1000, now, 'inbox', null)).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });
  it('shares a cumulative byte budget across successful requests and cancels an over-budget stream', async () => {
    const f = readerFixture(() => ({ emailAddress: scope.binding.mailbox, historyId: '1' }));
    const bytes = Buffer.byteLength(
      JSON.stringify({ emailAddress: scope.binding.mailbox, historyId: '1' }),
    );
    const reader = createGmailReader(scope.binding, f.access, {
      fetch: f.fetcher,
      maxBytes: bytes,
    });
    await reader.profile();
    await expect(reader.profile()).rejects.toMatchObject({ code: 'limit' });
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(20));
      },
      cancel,
    });
    const streamed = createGmailReader(scope.binding, f.access, {
      fetch: vi.fn().mockResolvedValue(new Response(stream)),
      maxBytes: 10,
    });
    await expect(streamed.profile()).rejects.toMatchObject({ code: 'limit' });
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('checks the elapsed budget again after credentials and refuses retries beyond its remaining window', async () => {
    let clock = 0;
    const f = readerFixture();
    f.access.mockImplementation(() => {
      clock = 100;
      return Promise.resolve('fixture');
    });
    const reader = createGmailReader(scope.binding, f.access, {
      fetch: f.fetcher,
      clock: () => clock,
      maxDurationMs: 100,
    });
    await expect(reader.profile()).rejects.toMatchObject({ code: 'limit' });
    expect(f.fetcher).not.toHaveBeenCalled();
    const retry = readerFixture(
      () => new Response(null, { status: 429, headers: { 'retry-after': '2' } }),
    );
    const bounded = createGmailReader(scope.binding, retry.access, {
      fetch: retry.fetcher,
      sleep: retry.sleep,
      maxDurationMs: 100,
    });
    await expect(bounded.profile()).rejects.toMatchObject({ code: 'limit' });
    expect(retry.sleep).not.toHaveBeenCalled();
    expect(retry.fetcher).toHaveBeenCalledOnce();
  });
  it('expires a hanging credential lookup and never dispatches afterward', async () => {
    const f = readerFixture();
    let finish: (token: string) => void = () => undefined;
    f.access.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const reader = createGmailReader(scope.binding, f.access, {
      fetch: f.fetcher,
      maxDurationMs: 15,
    });
    await expect(reader.profile()).rejects.toMatchObject({ code: 'limit' });
    finish('fixture-only');
    await Promise.resolve();
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it('cancels a stalled body at the shared deadline and shares bytes across concurrent requests', async () => {
    const f = readerFixture();
    const cancel = vi.fn();
    const stalled = createGmailReader(scope.binding, f.access, {
      maxDurationMs: 15,
      fetch: vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }))),
    });
    await expect(stalled.profile()).rejects.toMatchObject({ code: 'limit' });
    expect(cancel).toHaveBeenCalledOnce();
    const payload = JSON.stringify({ emailAddress: scope.binding.mailbox, historyId: '1' });
    const concurrent = createGmailReader(scope.binding, f.access, {
      maxBytes: Buffer.byteLength(payload),
      fetch: vi.fn().mockImplementation(() => Promise.resolve(new Response(payload))),
    });
    const results = await Promise.allSettled([concurrent.profile(), concurrent.profile()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });
  it('bounds cleanup of a provider failure body instead of hanging before retry', async () => {
    const f = readerFixture();
    const response = new Response(
      new ReadableStream({ cancel: () => new Promise<void>(() => undefined) }),
      { status: 503 },
    );
    const reader = createGmailReader(scope.binding, f.access, {
      maxDurationMs: 15,
      fetch: vi.fn().mockResolvedValue(response),
    });
    await expect(reader.profile()).rejects.toMatchObject({ code: 'limit' });
  });
});
