import { MOBILE_API_VERSION, MOBILE_API_VERSION_HEADER } from '@procuremate/shared-types';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BODY_LIMIT_DEFAULT, BODY_LIMIT_UPLOAD } from '@/lib/api/body-limit';

const { updateSessionMock, warnMock } = vi.hoisted(() => ({
  updateSessionMock: vi.fn(),
  warnMock: vi.fn(),
}));

vi.mock('@/lib/supabase/middleware', () => ({
  updateSession: updateSessionMock,
}));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: warnMock, error: vi.fn(), alert: vi.fn() },
}));

import { middleware } from '../../middleware';

/** Credentials a real caller sends, so a test can prove none of them reach a log line. */
const CREDENTIALS = {
  authorization: 'Bearer helper-secret-token',
  cookie: 'sb-access-token=cookie-secret',
};

function expectNoCredentialLogged() {
  const logged = JSON.stringify(warnMock.mock.calls);
  expect(logged).not.toContain('helper-secret-token');
  expect(logged).not.toContain('cookie-secret');
}

function request(path: string, version?: string): NextRequest {
  return new NextRequest(`https://app.test${path}`, {
    method: 'POST',
    headers:
      version === undefined
        ? undefined
        : {
            ...CREDENTIALS,
            [MOBILE_API_VERSION_HEADER]: version,
          },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('API mobile-version middleware guard', () => {
  it.each([
    '/api/inventory/11111111-1111-4111-8111-111111111111/adjust',
    '/api/onboarding/confirm',
    '/api/inventory/photo-scan',
  ])('blocks an incompatible native mutation before forwarding %s', async (path) => {
    const response = await middleware(request(path, '0'));

    expect(response.status).toBe(409);
    expect(response.headers.get('x-middleware-next')).toBeNull();
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        message: 'Update ProcureMate to continue',
        code: 'mobile_version',
      },
    });
  });

  // An outdated phone is locked out of every route; this line is the only server-side trace.
  it('logs one warn line naming the path and both contract versions', async () => {
    const response = await middleware(request('/api/mobile/bootstrap', '0'));

    expect(response.status).toBe(409);
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledWith('api request refused in middleware', {
      subsystem: 'web:middleware',
      code: 'mobile_version',
      method: 'POST',
      path: '/api/mobile/bootstrap',
      client_version: '0',
      server_version: MOBILE_API_VERSION,
      request_id: response.headers.get('x-request-id'),
    });
    expectNoCredentialLogged();
  });

  it('never logs a version header that is not a plain number', async () => {
    await middleware(request('/api/mobile/bootstrap', 'x'.repeat(500)));

    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledWith(
      'api request refused in middleware',
      expect.objectContaining({ code: 'mobile_version', client_version: null }),
    );
    expect(JSON.stringify(warnMock.mock.calls)).not.toContain('xxxx');
  });

  it('keeps headerless web API callers unchanged', async () => {
    const response = await middleware(request('/api/inventory/item/adjust'));

    expect(response.status).toBe(200);
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(warnMock).not.toHaveBeenCalled();
  });

  it('forwards callers on the supported mobile contract', async () => {
    const response = await middleware(
      request('/api/inventory/item/adjust', String(MOBILE_API_VERSION)),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(warnMock).not.toHaveBeenCalled();
  });
});

describe('API body-size middleware guard', () => {
  function sized(path: string, bytes: number): NextRequest {
    return new NextRequest(`https://app.test${path}?grant=query-secret`, {
      method: 'POST',
      headers: {
        ...CREDENTIALS,
        'content-type': 'application/json',
        'content-length': String(bytes),
      },
    });
  }

  it('refuses an oversized JSON body before its route runs', async () => {
    const response = await middleware(sized('/api/inventory', 3 * 1024 * 1024));

    expect(response.status).toBe(413);
    expect(response.headers.get('x-middleware-next')).toBeNull();
  });

  // This 413 used to write nothing: every reach clip died here for weeks (#923)
  // while the recognizer looked silent.
  it('logs one warn line with the path, declared size and the limit it broke', async () => {
    const response = await middleware(sized('/api/inventory', 3 * 1024 * 1024));

    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledWith('api request refused in middleware', {
      subsystem: 'web:middleware',
      code: 'payload_too_large',
      method: 'POST',
      path: '/api/inventory',
      content_length: 3 * 1024 * 1024,
      limit: BODY_LIMIT_DEFAULT,
      upload_path: false,
      request_id: response.headers.get('x-request-id'),
    });
    expectNoCredentialLogged();
    // The path only: a query string can carry a grant.
    expect(JSON.stringify(warnMock.mock.calls)).not.toContain('query-secret');
  });

  it('says when the refused body was on an upload route', async () => {
    await middleware(sized('/api/agent/recognize', BODY_LIMIT_UPLOAD + 1));

    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledWith(
      'api request refused in middleware',
      expect.objectContaining({
        code: 'payload_too_large',
        path: '/api/agent/recognize',
        content_length: BODY_LIMIT_UPLOAD + 1,
        limit: BODY_LIMIT_UPLOAD,
        upload_path: true,
      }),
    );
  });

  // The helper holds a clip's frames under 3 MiB; every one is over the JSON default.
  it("forwards the helper's reach clip to the recognizer", async () => {
    const response = await middleware(sized('/api/agent/recognize', 3 * 1024 * 1024));

    expect(response.status).toBe(200);
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(warnMock).not.toHaveBeenCalled();
  });
});
