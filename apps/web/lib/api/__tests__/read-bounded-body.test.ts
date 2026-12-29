import { describe, expect, it } from 'vitest';
import {
  PayloadTooLargeError,
  readBoundedBody,
  readBoundedJson,
} from '@/lib/api/read-bounded-body';

describe('bounded request body reader', () => {
  it('returns a body at the exact byte limit', async () => {
    const request = new Request('http://test/upload', { method: 'POST', body: '1234' });
    const body = await readBoundedBody(request, 4);
    expect(Array.from(body)).toEqual(Array.from(new TextEncoder().encode('1234')));
  });

  it('cancels an undeclared/chunked body as soon as it exceeds the limit', async () => {
    const request = new Request('http://test/upload', { method: 'POST', body: '12345' });
    await expect(readBoundedBody(request, 4)).rejects.toBeInstanceOf(PayloadTooLargeError);
  });

  it('parses bounded JSON', async () => {
    const request = new Request('http://test/json', { method: 'POST', body: '{"ok":true}' });
    await expect(readBoundedJson(request, 32)).resolves.toEqual({ ok: true });
  });
});
