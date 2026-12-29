import { scrubNativeEvent, scrubText } from '../scrub';

describe('scrubText', () => {
  it.each([
    'file:///var/mobile/Containers/Data/Application/ABC/captures/capture-1.jpg',
    'ph://A1B2C3/L0/001',
    'content://media/external/images/media/42',
    '/data/user/0/com.procuremate.app/files/captures/capture-1.jpg',
    '/storage/emulated/0/DCIM/receipt.jpg',
  ])('removes the on-device location %s', (path) => {
    const scrubbed = scrubText(`could not read ${path}`);
    expect(scrubbed).not.toContain(path);
    expect(scrubbed).toContain('[redacted path]');
  });

  it('removes a bearer token but keeps the surrounding message readable', () => {
    expect(scrubText('failed with Authorization: Bearer aaa.bbb.ccc')).toBe(
      'failed with Authorization: Bearer [redacted]',
    );
  });

  it('removes an address that landed in free text', () => {
    expect(scrubText('sign-in failed for alex@example.com')).toBe('sign-in failed for [redacted]');
  });

  it('leaves an ordinary message alone', () => {
    expect(scrubText('Capture queue is full. Retry or discard a waiting capture.')).toBe(
      'Capture queue is full. Retry or discard a waiting capture.',
    );
  });
});

describe('scrubNativeEvent', () => {
  it('keeps the user id for grouping but drops address and IP', () => {
    const event = scrubNativeEvent({
      user: { id: 'user-1', email: 'alex@example.com', ip_address: '203.0.113.7' },
    });

    expect(event.user).toEqual({ id: 'user-1', email: '[redacted]', ip_address: '0.0.0.0' });
  });

  it('redacts credential-shaped keys wherever they appear', () => {
    const event = scrubNativeEvent({
      extra: {
        accessToken: 'aaa.bbb.ccc',
        supabaseAnonKey: 'public-key',
        organizationId: 'org-1',
        nested: { authorization: 'Bearer aaa.bbb.ccc', roomId: 'room-1' },
      },
    });

    expect(event.extra).toEqual({
      accessToken: '[redacted]',
      supabaseAnonKey: '[redacted]',
      // Non-sensitive operational context survives, or the report is useless.
      organizationId: 'org-1',
      nested: { authorization: '[redacted]', roomId: 'room-1' },
    });
  });

  it('never ships a captured file location through breadcrumbs', () => {
    const event = scrubNativeEvent({
      breadcrumbs: [
        {
          message: 'uploading file:///var/mobile/captures/capture-1.jpg',
          data: { privateFilePath: '/data/user/0/com.procuremate.app/files/captures/a.jpg' },
        },
      ],
    });

    const [crumb] = event.breadcrumbs ?? [];
    expect(crumb?.message).toBe('uploading [redacted path]');
    expect(crumb?.data?.privateFilePath).toBe('[redacted path]');
  });

  it('scrubs request urls and headers', () => {
    const event = scrubNativeEvent({
      request: {
        url: 'https://www.procuremateai.com/api/mobile/scan/analyze',
        headers: { authorization: 'Bearer aaa.bbb.ccc', 'x-request-id': 'req-1' },
      },
    });

    expect(event.request?.headers).toEqual({
      authorization: '[redacted]',
      'x-request-id': 'req-1',
    });
    expect(event.request?.url).toBe('https://www.procuremateai.com/api/mobile/scan/analyze');
  });

  it('does not fail on an event with nothing to scrub', () => {
    expect(scrubNativeEvent({})).toEqual({ user: { ip_address: '0.0.0.0' } });
  });

  it.each([undefined, '__auto__', '2001:db8::1'])('prevents IP inference for %s', (ipAddress) => {
    const original = {
      user: {
        id: 'user-1',
        ...(ipAddress === undefined ? {} : { ip_address: ipAddress }),
        geo: { city: 'Private city' },
      },
    };
    expect(scrubNativeEvent(original).user).toEqual({ id: 'user-1', ip_address: '0.0.0.0' });
    expect(original.user.geo.city).toBe('Private city');
  });

  it('scrubs exception messages without discarding source-map stack frames', () => {
    const original = {
      exception: {
        values: [
          {
            value: 'Cannot upload file:///var/mobile/private/receipt.jpg for alex@example.com',
            stacktrace: { frames: [{ filename: 'app:///index.android.bundle', lineno: 42 }] },
          },
        ],
      },
    };
    const event = scrubNativeEvent(original);
    expect(event.exception.values[0]?.value).toBe('Cannot upload [redacted path] for [redacted]');
    expect(event.exception.values[0]?.stacktrace).toEqual(original.exception.values[0]?.stacktrace);
    expect(original.exception.values[0]?.value).toContain('receipt.jpg');
  });

  it('removes request contents, signed URLs and extra user fields from diagnostic events', () => {
    const event = scrubNativeEvent({
      user: { id: 'user-1', username: 'Alex', name: 'Private Name' },
      request: {
        url: 'https://storage.example.com/object?token=private-upload-signature#private',
        data: { invoice: 'private invoice contents' },
        cookies: { session: 'private-cookie' },
        query_string: 'token=private-token',
      },
      transaction: 'procuremate://auth/callback?code=private-code',
      spans: [
        {
          description: 'POST https://api.example.com/upload?signature=private-signature',
          data: {
            'http.url': 'https://api.example.com/upload?token=private-token',
            password: 'private-password',
          },
        },
      ],
    });
    expect(event.user).toEqual({ id: 'user-1', ip_address: '0.0.0.0' });
    expect(event.request.url).toBe('https://storage.example.com/object');
    expect(event.request.data).toBeUndefined();
    expect(event.request.cookies).toBeUndefined();
    expect(event.request.query_string).toBeUndefined();
    expect(event.transaction).toBe('procuremate://auth/callback');
    expect(event.spans[0]?.description).toBe('POST https://api.example.com/upload');
    expect(event.spans[0]?.data).toEqual({
      'http.url': 'https://api.example.com/upload',
      password: '[redacted]',
    });
    expect(JSON.stringify(event)).not.toContain('private');
  });
});
