import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { APP_ROUTE_CATALOG } from '../app-route-catalog';

const appRoot = path.resolve(process.cwd(), 'app', '(app)');

function pageRoutes(dir = appRoot): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) return pageRoutes(absolute);
    if (entry.name !== 'page.tsx') return [];
    const relative = path.relative(appRoot, dir).split(path.sep).filter(Boolean);
    return [`/${relative.join('/')}`];
  });
}

describe('authenticated route reachability catalog', () => {
  it('classifies every app page exactly once', () => {
    const pages = pageRoutes().sort();
    const catalog = APP_ROUTE_CATALOG.map((entry) => entry.route).sort();
    expect(catalog).toEqual(pages);
    expect(new Set(catalog).size).toBe(catalog.length);
  });

  it('records a visible entry plus role and platform access for every route', () => {
    for (const route of APP_ROUTE_CATALOG) {
      expect(route.entry.trim(), route.route).not.toBe('');
      expect(route.roles.length, route.route).toBeGreaterThan(0);
      expect(route.platforms.length, route.route).toBeGreaterThan(0);
      expect(route.platforms, route.route).toContain('web');
    }
  });

  it('keeps the primary destinations explicit', () => {
    expect(
      APP_ROUTE_CATALOG.filter((entry) => entry.kind === 'primary').map((entry) => entry.route),
    ).toEqual(['/dashboard', '/inventory', '/buy', '/timeline']);
  });

  it('keeps every removed sidebar door behind a visible product entry', () => {
    const byRoute = new Map(APP_ROUTE_CATALOG.map((entry) => [entry.route, entry]));

    expect(byRoute.get('/locations')?.entry).toBe('Redirects to Inventory');
    expect(byRoute.get('/requests')?.entry).toMatch(/Home requests card/);
    expect(byRoute.get('/receiving')?.entry).toMatch(/Restock: On the way/);
    expect(byRoute.has('/invoices')).toBe(false);
    expect(byRoute.get('/camera')?.kind).toBe('redirect');
    expect(byRoute.get('/camera')?.entry).toBe('Redirects to Camera settings');
    expect(byRoute.get('/reports')?.entry).toMatch(/Activity: Reports/);
    expect(byRoute.get('/settings')?.entry).toMatch(/Account menu/);
    expect(byRoute.get('/settings/ai-usage')?.entry).toMatch(/90% warning/);
  });
});
