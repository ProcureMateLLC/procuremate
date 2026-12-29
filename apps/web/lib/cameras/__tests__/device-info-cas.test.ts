import { describe, expect, it, vi } from 'vitest';
import { PostgrestClient } from '@supabase/postgrest-js';

describe('camera device_info compare-and-swap filter', () => {
  it('serializes an exact JSON object instead of [object Object]', async () => {
    let requestUrl = '';
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      requestUrl =
        input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
      return Promise.resolve(
        new Response('[]', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    const client = new PostgrestClient('https://example.test/rest/v1', { fetch: fetchMock });
    const deviceInfo = {
      agent_identity: 'onvif:urn:uuid:camera-1',
      setup_dismissed_at: '2026-08-20T12:00:00.000Z',
    };

    await client
      .from('cameras')
      .select('id')
      .filter('device_info', 'eq', JSON.stringify(deviceInfo));

    expect(new URL(requestUrl).searchParams.get('device_info')).toBe(
      `eq.${JSON.stringify(deviceInfo)}`,
    );
    expect(requestUrl).not.toContain('%5Bobject+Object%5D');
  });
});
