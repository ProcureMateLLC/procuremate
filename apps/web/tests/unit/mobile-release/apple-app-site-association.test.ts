import { describe, expect, it } from 'vitest';
import { GET } from '../../../app/.well-known/apple-app-site-association/route';

describe('GET /.well-known/apple-app-site-association', () => {
  it('associates only the exact landed authentication and product paths', async () => {
    const response = GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toContain('public');
    await expect(response.json()).resolves.toEqual({
      applinks: {
        apps: [],
        details: [
          {
            appID: '6H8VWW4K3H.com.procuremate.app',
            paths: [
              '/auth/callback*',
              '/inventory',
              '/inventory/*',
              '/timeline',
              '/reports',
              '/reports/*',
              '/requests',
              '/requests/*',
              '/receiving',
              '/receiving/*',
              '/argus',
              '/notifications',
              '/notifications/*',
              '/profile',
              '/settings',
              '/invoices',
              '/invoices/*',
            ],
          },
        ],
      },
    });
  });
});
