import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHAT_PRODUCT_PATHS } from '@procuremate/shared-types';
import { findProductFeature, PRODUCT_FEATURES } from '../product-guide';
import { APP_ROUTE_CATALOG } from '@/lib/navigation/app-route-catalog';
import { mobileWebDestinationAllowed, mobileWebTarget } from '@/lib/mobile/web-handoff';

// Both admitted by the Restock gate unless a test says otherwise.
const manager = { role: 'manager' as const, restockRefusal: null };
const staff = { role: 'staff' as const, restockRefusal: null };

const readSource = (...segments: string[]) =>
  fs.readFileSync(path.resolve(process.cwd(), ...segments), 'utf8');

describe('product guide', () => {
  it.each([
    ['where are the QR codes for rooms?', 'qr-counts'],
    ['show me the stock list', 'inventory'],
    ['where can I manage buildings?', 'rooms-buildings'],
    ['how do I give someone access?', 'team-invites'],
    ['pair a shelf camera', 'camera-setup'],
    ['where do I approve camera changes?', 'camera-review'],
    ['a delivery came, where do I put it away?', 'receiving'],
    ['scan an invoice PDF', 'invoice-upload'],
    ['what did we order before?', 'order-history'],
    ['show me cheaper vendor options', 'savings'],
    ['where is the supplier report?', 'reports'],
    ['how can staff ask for supplies?', 'requests'],
    ['where are imports and exports?', 'inventory-lists'],
    ['bulk add inventory from Excel', 'inventory-import'],
    ['download inventory as CSV', 'inventory-export'],
    ['when is something considered low?', 'par-levels'],
    ['rebalance rooms instead of ordering', 'move-stock'],
    ['why buy versus move?', 'buy-board'],
    ['why did a low confidence count need review?', 'confidence'],
    ['who changed inventory?', 'activity'],
  ])('matches awkward product language: %s', (query, id) => {
    const result = findProductFeature(query, manager);
    expect(result.matched).toBe(true);
    if (result.matched) {
      expect(result.feature.id).toBe(id);
      expect(result.feature.destination).not.toBeNull();
    }
  });

  it('keeps every catalog route inside the app shell and the shared trusted vocabulary', () => {
    const appRoutes = new Set(APP_ROUTE_CATALOG.map((entry) => entry.route));
    for (const feature of PRODUCT_FEATURES) {
      const route = feature.path.split('?')[0] ?? '';
      // The route catalog classifies `app/(app)/**` only, so this is also the
      // guard that no destination opens a page without app chrome.
      expect(appRoutes.has(route), feature.id).toBe(true);
      const result = findProductFeature(feature.title, manager);
      expect(result).toMatchObject({ matched: true, feature: { id: feature.id } });
      if (result.matched) {
        expect(result.feature.destination).toMatchObject({
          kind: 'product',
          path: feature.path,
        });
      }
    }
  });

  it('explains manager features to staff without emitting unusable CTAs', () => {
    const result = findProductFeature('invite a teammate', {
      role: 'staff',
    });
    expect(result.matched).toBe(true);
    if (result.matched) {
      expect(result.feature.available).toBe(false);
      expect(result.feature.audience).toBe('managers');
      expect(result.feature.destination).toBeNull();
      expect(result.feature.unavailableReason).toMatch(/managers/i);
      expect(result.feature.explanation.length).toBeGreaterThan(20);
    }
  });

  it('opens the live camera hub without exposing gated Helper URLs', () => {
    const result = findProductFeature('connect camera', { role: 'owner' });
    expect(result).toMatchObject({
      matched: true,
      feature: {
        id: 'camera-setup',
        available: true,
        destination: { kind: 'product', path: '/camera' },
      },
    });
  });

  it('does not guess when no catalog phrase is close enough', () => {
    expect(findProductFeature('make the logo purple', manager)).toMatchObject({
      matched: false,
      feature: null,
    });
  });

  it('takes mobile managers to native rooms to manage QR codes', () => {
    expect(findProductFeature('room QR codes', manager)).toMatchObject({
      matched: true,
      feature: {
        id: 'qr-counts',
        destination: {
          mobile: { kind: 'native', destination: { screen: 'track', filter: 'rooms' } },
        },
      },
    });
    expect(findProductFeature('room QR codes', { role: 'staff' })).toMatchObject({
      matched: true,
      feature: { available: false, destination: null },
    });
  });
});

// Every "say so and open the page with find-feature" line in the Argus prompt is
// only true if the phrase a person actually uses lands on that page. These are
// the handoffs the prompt promises for what Argus deliberately cannot do.
describe('product guide — the pages Argus hands off to', () => {
  it.each([
    // Purchasing: Argus never links a store or places an order.
    ['connect a store', 'purchasing-settings'],
    ['link amazon', 'purchasing-settings'],
    ['purchasing settings', 'purchasing-settings'],
    ['where do I unlink our store account?', 'purchasing-settings'],
    ['place an order', 'place-order'],
    ['where is the checkout?', 'place-order'],
    // Cameras: setup, pairing and the watched area need the machine or a canvas.
    ['open the Cameras page', 'camera-setup'],
    ['change the area the camera watches', 'camera-setup'],
    ['edit the watched area', 'camera-setup'],
    // Review: Argus can discard a detection but never approve one.
    ['the review screen', 'camera-review'],
    ['approve this detection', 'camera-review'],
    ['accept the camera count', 'camera-review'],
    // The prompt's own "Settings → X" wording must land too.
    ['Settings → Purchasing', 'purchasing-settings'],
    ['Settings → Notifications', 'notification-settings'],
    ['Settings → Billing', 'billing'],
    ['Settings → Workspace', 'workspace-settings'],
    ['Settings → AI usage', 'ai-credit'],
    // Settings and reports (Phase 5).
    ['stop the low stock emails', 'notification-settings'],
    ['turn on the daily summary', 'notification-settings'],
    ['upgrade to Pro', 'billing'],
    ['update our card', 'billing'],
    // "buy" alone is a Buy board alias; AI credit must still win this phrase.
    ['buy more AI credit', 'ai-credit'],
    ['change the AI model', 'ai-credit'],
    ['rename our workspace', 'workspace-settings'],
    ['where do I change the hub building?', 'workspace-settings'],
    ["where's the camera sign?", 'monitoring-notice'],
    ['print the monitoring notice', 'monitoring-notice'],
  ])('%s → %s', (query, id) => {
    const result = findProductFeature(query, manager);
    expect(result).toMatchObject({ matched: true, feature: { id, available: true } });
  });

  // Pinned on purpose: `apps/mobile/src/lib/navigation/__tests__/argus-route.test.tsx`
  // opens these exact follow-ups on the phone (mobile cannot import apps/web), so
  // a change here must be made there too.
  const HANDOFFS = [
    {
      id: 'purchasing-settings',
      audience: 'managers',
      path: '/settings/purchasing',
      mobile: { kind: 'web_handoff', destination: 'settings-vendors' },
    },
    {
      id: 'place-order',
      audience: 'managers',
      path: '/buy?tab=buy',
      mobile: { kind: 'web_handoff', destination: 'inventory' },
    },
    {
      id: 'notification-settings',
      audience: 'managers',
      path: '/settings/notifications',
      mobile: { kind: 'web_handoff', destination: 'settings-notifications' },
    },
    {
      id: 'billing',
      audience: 'managers',
      path: '/settings?tab=billing',
      mobile: { kind: 'web_handoff', destination: 'settings-billing' },
    },
    {
      id: 'ai-credit',
      audience: 'everyone',
      path: '/settings/ai-usage',
      mobile: { kind: 'native', destination: { screen: 'profile' } },
    },
    {
      id: 'workspace-settings',
      audience: 'managers',
      path: '/settings?tab=workspace',
      mobile: { kind: 'web_handoff', destination: 'settings-members' },
    },
    {
      id: 'monitoring-notice',
      audience: 'managers',
      path: '/settings?tab=workspace',
      mobile: { kind: 'web_handoff', destination: 'settings-members' },
    },
  ] as const;

  it.each(HANDOFFS)(
    'opens $path for owners and managers, and for staff only when its audience is $audience',
    ({ id, audience, path: productPath, mobile }) => {
      const feature = PRODUCT_FEATURES.find((f) => f.id === id);
      expect(feature, id).toBeDefined();
      // Owner/manager jobs: the settings pages' writes and checkout refuse staff
      // (PATCH /api/org, the store-connection and order routes, billing).
      // AI credit is a read every role already has on both clients.
      expect(feature?.audience).toBe(audience);
      expect(CHAT_PRODUCT_PATHS).toContain(productPath);

      const destination = { kind: 'product', path: productPath, mobile };
      const open = findProductFeature(feature?.title ?? '', manager);
      expect(open).toMatchObject({
        matched: true,
        feature: { id, available: true, destination },
      });

      const forStaff = findProductFeature(feature?.title ?? '', staff);
      expect(forStaff).toMatchObject(
        audience === 'everyone'
          ? { matched: true, feature: { id, available: true, destination } }
          : { matched: true, feature: { id, available: false, destination: null } },
      );
    },
  );
});

describe('product guide — every destination opens for the people it is offered to', () => {
  it('uses every trusted path, so the phone accepts nothing Argus can never send', () => {
    const used = new Set(PRODUCT_FEATURES.map((f) => f.path));
    expect(CHAT_PRODUCT_PATHS.filter((p) => !used.has(p))).toEqual([]);
  });

  it('gives each feature a unique id', () => {
    const ids = PRODUCT_FEATURES.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('never offers staff a page the route catalog reserves for admins', () => {
    const roles = new Map(APP_ROUTE_CATALOG.map((entry) => [entry.route, entry.roles]));
    for (const feature of PRODUCT_FEATURES.filter((f) => f.audience === 'everyone')) {
      const route = feature.path.split('?')[0] ?? '';
      expect(roles.get(route) ?? [], feature.id).toContain('staff');
    }
  });

  it('points every settings tab path at a tab the Settings page renders', () => {
    const source = readSource('app', '(app)', 'settings', 'settings-client.tsx');
    const tabsBlock = /const TABS[^=]*=\s*\[([\s\S]*?)\];/.exec(source)?.[1];
    if (!tabsBlock) throw new Error('Settings TABS not found');
    const tabs = new Set([...tabsBlock.matchAll(/id:\s*'([^']+)'/g)].map((m) => m[1]));
    expect(tabs.size).toBeGreaterThan(0);
    for (const feature of PRODUCT_FEATURES) {
      const [route, query] = feature.path.split('?');
      if (route !== '/settings') continue;
      const tab = new URLSearchParams(query).get('tab');
      expect(tab !== null && tabs.has(tab), feature.id).toBe(true);
    }
  });

  it('hands the phone off only to a page the signed hand-off serves to that audience', () => {
    for (const feature of PRODUCT_FEATURES) {
      if (feature.mobile.kind !== 'web_handoff') continue;
      const key = feature.mobile.destination;
      expect(mobileWebTarget(key), feature.id).not.toBeNull();
      // A staff-audience feature handed to a manager-only page would open a
      // refusal on the phone — the dead end this guide exists to prevent.
      const role = feature.audience === 'everyone' ? 'staff' : 'manager';
      expect(mobileWebDestinationAllowed(key, role), feature.id).toBe(true);
    }
  });

  it('lands the phone hand-offs one step from the web page when no exact one exists', () => {
    // The hand-off vocabulary has no key for these pages, so the phone opens the
    // web page whose header, tab row or menu reaches them; the web opens them
    // directly. The instructions name that last step.
    expect(mobileWebTarget('settings-vendors')).toBe('/settings?tab=vendors');
    expect(mobileWebTarget('settings-members')).toBe('/settings?tab=members');
    expect(mobileWebTarget('inventory')).toBe('/inventory');
    const byId = new Map(PRODUCT_FEATURES.map((f) => [f.id, f]));
    expect(byId.get('purchasing-settings')?.instructions).toMatch(/Purchasing/);
    expect(byId.get('workspace-settings')?.instructions).toMatch(/Workspace/);
    expect(byId.get('monitoring-notice')?.instructions).toMatch(/Workspace/);
    expect(byId.get('place-order')?.instructions).toMatch(/Restock from its menu/);
  });

  it('does not promise a report download that no report offers', () => {
    const reports = PRODUCT_FEATURES.find((f) => f.id === 'reports');
    expect(reports?.aliases).not.toContain('download report');
    expect(`${reports?.explanation} ${reports?.instructions}`).not.toMatch(/download|csv|pdf/i);
  });
});

// "Where are my notifications?" is a question about a person's own feed — the
// bell, the phone's Notifications screen — which every role has. It must never
// land on the team-wide alert rules, which refuse staff.
describe('product guide — the notification feed is not the alert rules', () => {
  it.each(['where are my notifications?', 'any alerts?', 'show my notifications', 'alerts'])(
    '%s does not resolve to notification settings, for staff or managers',
    (query) => {
      for (const context of [staff, manager]) {
        const result = findProductFeature(query, context);
        expect(result.matched ? result.feature.id : null, query).not.toBe('notification-settings');
      }
    },
  );

  it('keeps only the rule-specific phrases on notification settings', () => {
    const feature = PRODUCT_FEATURES.find((f) => f.id === 'notification-settings');
    expect(feature?.aliases).not.toContain('notifications');
    expect(feature?.aliases).not.toContain('alerts');
    expect(findProductFeature('notification settings', manager)).toMatchObject({
      matched: true,
      feature: { id: 'notification-settings', available: true },
    });
  });
});

// The AI credit page and the phone's Profile show usage to every role; refusing
// staff something the UI already gives them is the contract the tool states.
describe('product guide — read-only pages every role has', () => {
  it('opens AI credit for staff on both clients', () => {
    expect(findProductFeature('how much AI credit is left?', staff)).toMatchObject({
      matched: true,
      feature: {
        id: 'ai-credit',
        audience: 'everyone',
        available: true,
        unavailableReason: null,
        destination: {
          kind: 'product',
          path: '/settings/ai-usage',
          mobile: { kind: 'native', destination: { screen: 'profile' } },
        },
      },
    });
  });

  // The reports read gives staff usage figures "the same ones the Reports tab
  // shows" — the guide must not then call that tab manager-only.
  it('opens Reports for staff, matching the route catalog', () => {
    expect(findProductFeature("where's the usage report?", staff)).toMatchObject({
      matched: true,
      feature: { id: 'reports', audience: 'everyone', available: true },
    });
    const roles = new Map(APP_ROUTE_CATALOG.map((entry) => [entry.route, entry.roles]));
    for (const route of ['/timeline', '/reports/usage', '/reports/savings']) {
      expect(roles.get(route), route).toContain('staff');
    }
  });
});

// The Savings report is money already saved; the savings entry is projected
// switch savings on Buy. Asking for the report must open the report.
describe('product guide — the Savings report is a report', () => {
  it.each(['open the savings report', 'where is the savings report?', 'realized savings'])(
    '%s → reports',
    (query) => {
      expect(findProductFeature(query, manager)).toMatchObject({
        matched: true,
        feature: { id: 'reports', destination: { path: '/timeline?tab=reports' } },
      });
    },
  );

  it('still sends savings opportunities to Buy', () => {
    expect(findProductFeature('savings', manager)).toMatchObject({
      matched: true,
      feature: { id: 'savings' },
    });
  });
});

// The monitoring notice renders outside the app shell with no way back, which is
// why every in-app link to it opens a new tab. Argus opens destinations in place.
describe('product guide — the monitoring notice opens inside the app', () => {
  it('opens the Workspace tab, whose notice card opens the poster in a new tab', () => {
    expect(findProductFeature('print the monitoring notice', manager)).toMatchObject({
      matched: true,
      feature: {
        id: 'monitoring-notice',
        destination: { kind: 'product', path: '/settings?tab=workspace' },
      },
    });
    expect(CHAT_PRODUCT_PATHS).not.toContain('/notice');
    const settings = readSource('app', '(app)', 'settings', 'settings-client.tsx');
    expect(settings).toMatch(/href="\/notice"\s+target="_blank"/);
  });
});

describe('product guide — never instructs a save that cannot succeed', () => {
  it('saves through the guarded RPC while direct organization updates remain revoked', () => {
    const revoke = fs.readFileSync(
      path.resolve(
        process.cwd(),
        '..',
        '..',
        'supabase',
        'migrations',
        '20260805180238_drop_organizations_self_update_policy.sql',
      ),
      'utf8',
    );
    expect(revoke).toMatch(/revoke update on organizations from authenticated/);
    for (const route of [
      ['app', 'api', 'org', 'route.ts'],
      ['app', 'api', 'ai-usage', 'route.ts'],
    ]) {
      const source = readSource(...route);
      expect(source, route.join('/')).toMatch(/createClient\(\)/);
      expect(source, route.join('/')).toMatch(/\.rpc\('update_organization_settings'/);
      expect(source, route.join('/')).not.toMatch(/\.from\('organizations'\)\s*\.update\(/);
    }
  });

  it.each(['notification-settings', 'workspace-settings', 'ai-credit'])(
    '%s explains how to save the supported settings',
    (id) => {
      const feature = PRODUCT_FEATURES.find((f) => f.id === id);
      const text = `${feature?.explanation} ${feature?.instructions}`;
      expect(text).toMatch(/\bsave\b/i);
      expect(feature?.instructions).not.toMatch(/not saving right now/);
    },
  );
});

// Every Buy tab but Receiving, and the store-linking writes, sit behind the
// Restock gate: a refused session sees "coming soon" or an upgrade panel on the
// web and the phone. The guide asks the same gate and relays its own sentence.
describe('product guide — pages behind the Restock gate', () => {
  const GATED = [
    'order-history',
    'savings',
    'move-stock',
    'buy-board',
    'purchasing-settings',
    'place-order',
  ];

  it('marks exactly the Buy tabs the page gates, plus Purchasing', () => {
    const buyPage = readSource('app', '(app)', 'buy', 'page.tsx');
    // Receiving renders before the gate; every other tab after it.
    expect(buyPage.indexOf("params.tab === 'receiving'")).toBeGreaterThan(-1);
    expect(buyPage.indexOf("params.tab === 'receiving'")).toBeLessThan(
      buyPage.indexOf('restockAccessForSession()'),
    );
    const gated = PRODUCT_FEATURES.filter((f) => f.restockGated).map((f) => f.id);
    expect(gated.sort()).toEqual([...GATED].sort());
    for (const feature of PRODUCT_FEATURES) {
      const onGatedBuyTab =
        feature.path.startsWith('/buy') && feature.path !== '/buy?tab=receiving';
      if (onGatedBuyTab) expect(feature.restockGated, feature.id).toBe(true);
    }
  });

  it.each(GATED)('withholds %s with the gate’s own sentence when it refuses', (id) => {
    const feature = PRODUCT_FEATURES.find((f) => f.id === id);
    for (const sentence of [
      'Restock is coming soon.',
      'Upgrade to Pro in Settings → Billing to use purchasing and savings research.',
    ]) {
      expect(
        findProductFeature(feature?.title ?? '', { role: 'manager', restockRefusal: sentence }),
      ).toMatchObject({
        matched: true,
        feature: { id, available: false, destination: null, unavailableReason: sentence },
      });
    }
  });

  it.each(GATED)('withholds %s when the caller did not ask the gate', (id) => {
    const feature = PRODUCT_FEATURES.find((f) => f.id === id);
    const result = findProductFeature(feature?.title ?? '', { role: 'owner' });
    expect(result).toMatchObject({ matched: true, feature: { id, available: false } });
    if (result.matched) {
      expect(result.feature.destination).toBeNull();
      expect(result.feature.unavailableReason).toMatch(/Restock is not open to you/);
    }
  });

  // The finding's scenario: a Pro manager outside the preview allowlist.
  it('refuses "place an order" in the gate’s words instead of pointing at a cart they cannot see', () => {
    expect(
      findProductFeature('place an order', {
        role: 'manager',
        restockRefusal: 'Restock is coming soon.',
      }),
    ).toMatchObject({
      matched: true,
      feature: {
        id: 'place-order',
        available: false,
        destination: null,
        unavailableReason: 'Restock is coming soon.',
      },
    });
    expect(
      findProductFeature('connect our Amazon account', {
        role: 'manager',
        restockRefusal: 'Restock is coming soon.',
      }),
    ).toMatchObject({ matched: true, feature: { id: 'purchasing-settings', available: false } });
  });

  it('gives staff the role reason, not the gate’s, when both refuse', () => {
    const result = findProductFeature('buy board', {
      role: 'staff',
      restockRefusal: 'Restock is coming soon.',
    });
    expect(result).toMatchObject({
      matched: true,
      feature: { id: 'buy-board', available: false, destination: null },
    });
    if (result.matched) expect(result.feature.unavailableReason).toMatch(/managers/);
  });

  it('keeps Receiving open to a session the gate refuses', () => {
    expect(
      findProductFeature('receive delivery', {
        role: 'staff',
        restockRefusal: 'Restock is coming soon.',
      }),
    ).toMatchObject({
      matched: true,
      feature: { id: 'receiving', available: true, destination: { path: '/buy?tab=receiving' } },
    });
  });

  // The phone's Buy screen has no cart, so the ordering phrases must not open it.
  it.each(['place an order', 'place order', 'where is the checkout?', 'open the shopping cart'])(
    '%s never opens the phone’s cartless Buy screen',
    (query) => {
      const result = findProductFeature(query, manager);
      expect(result).toMatchObject({
        matched: true,
        feature: {
          id: 'place-order',
          destination: {
            path: '/buy?tab=buy',
            mobile: { kind: 'web_handoff', destination: 'inventory' },
          },
        },
      });
    },
  );

  it('keeps the ordering phrases off the Buy board entry', () => {
    const buyBoard = PRODUCT_FEATURES.find((f) => f.id === 'buy-board');
    for (const alias of ['place an order', 'place order', 'checkout', 'shopping cart']) {
      expect(buyBoard?.aliases, alias).not.toContain(alias);
    }
  });
});
