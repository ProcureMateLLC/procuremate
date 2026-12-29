import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  MOBILE_API_VERSION,
  MOBILE_API_VERSION_HEADER,
} from '../../../../packages/shared-types/src/mobile.ts';
import { runAcceptance, runFromEnvironment, QA_ADMIN_EMAIL } from '../qa-api-acceptance.mjs';

const ids = { user: 'user', org: 'org', building: 'building', room: 'room', item: 'item' };
const preferences = {
  notify_low_stock: true,
  notify_camera_offline: true,
  notify_review_queue: true,
  notify_daily_summary: false,
};

function fixture(options = {}) {
  const calls = [];
  let roomExists = !options.empty;
  let itemExists = !options.empty;
  let quantity = options.quantity ?? 10;
  let par = options.empty ? null : 10;
  let enabled = true;
  let revision = 0;
  let commits = 0;
  let bootstrapCount = 0;
  const item = () => ({
    id: ids.item,
    displayName: 'Mobile E2e Stock',
    quantityOnHand: quantity,
    par,
    room: { id: ids.room, name: 'Mobile E2E room' },
    building: { id: ids.building },
  });
  const qr = () => ({
    roomId: ids.room,
    enabled,
    revision: String(revision),
    url: 'private-qr-url',
    imageUri: 'private-image',
  });
  const request = async (path, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ path, method, ...init });
    if (path === '/api/mobile/bootstrap') {
      bootstrapCount++;
      return {
        apiVersion: MOBILE_API_VERSION,
        user: { id: ids.user, email: QA_ADMIN_EMAIL },
        organization: {
          id: options.changeScope && bootstrapCount > 1 ? 'another-org' : ids.org,
          name: options.wrongOrg ? 'Real Customer' : 'QA Automation Org',
        },
        role: options.staff || (options.loseRole && bootstrapCount > 1) ? 'staff' : 'owner',
        onboarding: {
          state: 'ready',
          organizationId: options.changeScope && bootstrapCount > 1 ? 'another-org' : ids.org,
        },
        capabilities: { atomic_scan_commit: true, item_edit: true, onboarding_capture: true },
      };
    }
    if (path === '/api/mobile/locations' && method === 'GET') {
      return {
        buildings: [
          ...(options.noRealBuildings
            ? []
            : [
                {
                  id: ids.building,
                  name: options.buildingName ?? 'QA Building',
                  rooms: roomExists
                    ? [
                        {
                          id: ids.room,
                          name: 'Mobile E2E room',
                          buildingId: ids.building,
                          reservedKind: null,
                        },
                      ]
                    : [],
                },
              ]),
          ...(options.extraBuildings ?? []),
        ],
      };
    }
    if (path === '/api/mobile/locations') {
      roomExists = true;
      return { id: ids.room };
    }
    if (path.startsWith('/api/mobile/inventory?')) {
      return {
        items: itemExists ? [item(), ...(options.duplicate ? [item()] : [])] : [],
        nextCursor: null,
        total: itemExists ? 1 : 0,
      };
    }
    if (path === '/api/mobile/inventory') {
      itemExists = true;
      return { item_ids: [ids.item], lines_applied: 1 };
    }
    if (path === `/api/mobile/inventory/${ids.item}`) {
      if (method === 'PATCH') par = init.body.reorder_point;
      return method === 'GET' ? { item: item() } : { id: ids.item };
    }
    if (path.endsWith('/qr')) {
      if (method === 'PATCH') {
        if (options.failRestore && init.body.action === 'enable')
          throw new Error('secret response');
        enabled = init.body.action === 'enable';
        revision++;
      }
      return qr();
    }
    if (path === '/api/mobile/scan/commit') {
      quantity = 11;
      commits++;
      return {
        room_id: ids.room,
        line_count: 1,
        applied: [
          {
            inventory_item_id: ids.item,
            change_id: 'change',
            previous_quantity: 10,
            counted_quantity: 11,
          },
        ],
      };
    }
    if (path.endsWith('/changes/change/undo')) {
      if (options.failUndo) throw new Error('private token');
      quantity = 10;
      return { correction_change_id: 'correction' };
    }
    if (path === '/api/mobile/notification-rules') {
      if (method === 'PATCH' && options.failPreferences) throw new Error('private token');
      return preferences;
    }
    throw new Error(`Unexpected test request ${path}`);
  };
  return { request, calls, state: () => ({ quantity, par, enabled, commits }) };
}

test('fixed QA identity agrees with the existing web fixture', async () => {
  const source = await readFile(
    new URL('../../../web/tests/e2e/helpers/qa-org.ts', import.meta.url),
    'utf8',
  );
  assert.ok(source.includes(`process.env.QA_ADMIN_EMAIL ?? '${QA_ADMIN_EMAIL}'`));
});

test('existing fixture never adds stock; roundtrips restore it and each write rechecks scope', async () => {
  const fake = fixture();
  const report = await runAcceptance({ request: fake.request, runKey: 'run' });
  assert.equal(report.ok, true);
  assert.deepEqual(fake.state(), { quantity: 10, par: 10, enabled: true, commits: 1 });
  assert.equal(fake.calls.filter((c) => c.path === '/api/mobile/inventory').length, 0);
  for (const [index, call] of fake.calls.entries()) {
    if (call.method !== 'GET') assert.equal(fake.calls[index - 1]?.path, '/api/mobile/bootstrap');
  }
  assert.deepEqual(
    fake.calls.find((c) => c.path === '/api/mobile/notification-rules' && c.method === 'PATCH')
      .body,
    preferences,
  );
  assert.doesNotMatch(JSON.stringify(report), /private|user|org|room|item/);
});

test('missing fixture is created once with stable keys; a second run discovers it', async () => {
  const fake = fixture({ empty: true });
  assert.equal((await runAcceptance({ request: fake.request, runKey: 'one' })).ok, true);
  assert.equal((await runAcceptance({ request: fake.request, runKey: 'two' })).ok, true);
  const creates = fake.calls.filter((c) => c.path === '/api/mobile/inventory');
  assert.equal(creates.length, 1);
  assert.equal(creates[0].body.lines[0].quantity, 10);
  assert.match(creates[0].key, /^pm511-fixture-v1:/);
  assert.equal(fake.state().quantity, 10);
});

test('one real QA building can be discovered after a rename; null-ID grouping is not a building', async () => {
  const fake = fixture({
    buildingName: 'Renamed QA facility',
    extraBuildings: [{ id: null, name: 'No building', rooms: [] }],
  });
  const report = await runAcceptance({ request: fake.request, runKey: 'run' });
  assert.equal(report.ok, true);
  assert.deepEqual(report.fixtureDiscovery, { realBuildingCount: 1, exactNameMatchCount: 0 });
  assert.doesNotMatch(JSON.stringify(report), /Renamed|facility|No building/);
});

for (const scenario of [
  { noRealBuildings: true, extraBuildings: [{ id: null, name: 'No building', rooms: [] }] },
  { extraBuildings: [{ id: 'second-building', name: 'Other QA building', rooms: [] }] },
  { extraBuildings: [{ id: 'second-building', name: 'Unassigned', rooms: [] }] },
]) {
  test(`missing or ambiguous real buildings stop before fixture mutation: ${JSON.stringify(scenario)}`, async () => {
    const fake = fixture(scenario);
    const report = await runAcceptance({ request: fake.request, runKey: 'run' });
    assert.equal(report.ok, false);
    assert.deepEqual(
      report.fixtureDiscovery,
      scenario.noRealBuildings
        ? { realBuildingCount: 0, exactNameMatchCount: 0 }
        : { realBuildingCount: 2, exactNameMatchCount: 1 },
    );
    assert.equal(
      fake.calls.filter((c) => c.method !== 'GET' && c.path !== '/api/mobile/notification-rules')
        .length,
      0,
    );
  });
}

for (const scenario of [
  { wrongOrg: true },
  { staff: true },
  { quantity: 11 },
  { duplicate: true },
]) {
  test(`refuses unsafe fixture without fixture writes: ${JSON.stringify(scenario)}`, async () => {
    const fake = fixture(scenario);
    const report = await runAcceptance({ request: fake.request, runKey: 'run' });
    assert.equal(report.ok, false);
    const writes = fake.calls.filter((c) => c.method !== 'GET');
    assert.equal(writes.filter((c) => c.path !== '/api/mobile/notification-rules').length, 0);
    if (scenario.wrongOrg || scenario.staff) assert.equal(writes.length, 0);
    else
      assert.equal(
        report.steps.find((step) => step.name === 'notification-persistence').status,
        'passed',
      );
  });
}

test('role revoked between initial check and mutation stops that mutation', async () => {
  const fake = fixture({ loseRole: true });
  const report = await runAcceptance({ request: fake.request, runKey: 'run' });
  assert.equal(report.ok, false);
  assert.equal(fake.calls.filter((c) => c.method !== 'GET').length, 0);
});

test('same named organization with a different ID cannot pass the repeated guard', async () => {
  const fake = fixture({ changeScope: true });
  const report = await runAcceptance({ request: fake.request, runKey: 'run' });
  assert.equal(report.ok, false);
  assert.equal(fake.calls.filter((c) => c.method !== 'GET').length, 0);
});

test('failed undo leaves an explicit dirty fixture and does not reset its stock', async () => {
  const fake = fixture({ failUndo: true });
  const report = await runAcceptance({ request: fake.request, runKey: 'run' });
  assert.equal(report.dirtyFixture, true);
  assert.equal(fake.state().quantity, 11);
  assert.equal(fake.calls.filter((c) => c.path === '/api/mobile/scan/commit').length, 1);
  assert.equal(
    fake.calls.some((c) => c.path.endsWith('/qr') && c.method === 'PATCH'),
    false,
  );
});

test('preference failure remains failure after successful count and QR restoration, without private errors', async () => {
  const fake = fixture({ failPreferences: true });
  const report = await runAcceptance({ request: fake.request, runKey: 'run' });
  assert.equal(report.ok, false);
  assert.equal(report.dirtyFixture, false);
  assert.equal(
    report.steps.find((step) => step.name === 'notification-persistence').status,
    'failed',
  );
  assert.doesNotMatch(JSON.stringify(report), /private|token/);
  assert.equal(fake.state().enabled, true);
  assert.equal(fake.state().quantity, 10);
});

test('unverified QR restoration marks dirty and stops before further writes', async () => {
  const fake = fixture({ failRestore: true });
  const report = await runAcceptance({ request: fake.request, runKey: 'run' });
  assert.equal(report.dirtyFixture, true);
  assert.equal(report.ok, false);
  assert.equal(report.steps.find((step) => step.name === 'qr-restored').status, 'failed');
});

test('lost count response retries the same key after a fresh guard and safely closes only its session', async () => {
  const fake = fixture();
  const commitKeys = [];
  let receipt;
  let logoutUrl;
  const fetcher = async (url, init) => {
    assert.equal(init.redirect, 'error');
    if (url.pathname === '/auth/v1/token') return Response.json({ access_token: 'private-token' });
    if (url.pathname === '/auth/v1/logout') {
      logoutUrl = url;
      return new Response(null, { status: 204 });
    }
    assert.equal(init.headers.Authorization, 'Bearer private-token');
    assert.equal(init.headers[MOBILE_API_VERSION_HEADER], String(MOBILE_API_VERSION));
    const call = {
      method: init.method,
      body: init.body ? JSON.parse(init.body) : undefined,
      key: init.headers['X-Client-Request-Id'],
    };
    if (url.pathname === '/api/mobile/scan/commit') {
      commitKeys.push(call.key);
      if (!receipt) {
        receipt = await fake.request(url.pathname, call);
        throw new Error('private-token');
      }
      assert.equal(fake.calls.at(-1).path, '/api/mobile/bootstrap');
      return Response.json({ ok: true, data: receipt });
    }
    return Response.json({ ok: true, data: await fake.request(url.pathname + url.search, call) });
  };
  const report = await runFromEnvironment(
    {
      EXPO_PUBLIC_API_BASE_URL: 'https://app.test',
      EXPO_PUBLIC_SUPABASE_URL: 'https://auth.test',
      EXPO_PUBLIC_SUPABASE_ANON_KEY: 'public-key',
      QA_ADMIN_EMAIL,
      QA_USER_PASSWORD: 'private-password',
      GITHUB_RUN_ID: 'run',
      GITHUB_RUN_ATTEMPT: '1',
    },
    fetcher,
  );
  assert.equal(report.ok, true);
  assert.deepEqual(commitKeys, ['pm511-acceptance:run:1:count', 'pm511-acceptance:run:1:count']);
  assert.equal(logoutUrl.search, '?scope=local');
  assert.equal(fake.state().commits, 1);
  assert.doesNotMatch(JSON.stringify(report), /private|password|token/);
});
