const association = {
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
} as const;

export const dynamic = 'force-static';

export function GET(): Response {
  return Response.json(association, {
    headers: {
      'Cache-Control': 'public, max-age=3600, s-maxage=3600',
    },
  });
}
