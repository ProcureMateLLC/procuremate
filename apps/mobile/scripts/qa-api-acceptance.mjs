// Normal handheld API acceptance against the existing isolated web QA tenant.
// No admin client, database access, environment-file loading, or billing resets.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  MOBILE_API_VERSION,
  MOBILE_API_VERSION_HEADER,
} from '../../../packages/shared-types/src/mobile.ts';

export const QA_ADMIN_EMAIL = 'qa-admin@procuremate-e2e.test';
const ORG = 'QA Automation Org';
const BUILDING = 'QA Building';
const ROOM = 'Mobile E2E room';
const ITEM = 'Mobile E2e Stock';
const PREFS = [
  'notify_low_stock',
  'notify_camera_offline',
  'notify_review_queue',
  'notify_daily_summary',
];

class CheckFailure extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}
function requireCheck(condition, code) {
  if (!condition) throw new CheckFailure(code);
}
function id(value) {
  requireCheck(typeof value === 'string' && value.length > 0, 'invalid_identifier');
  return encodeURIComponent(value);
}
function safeFailure(error) {
  return error instanceof CheckFailure
    ? { code: error.code, ...(error.status ? { httpStatus: error.status } : {}) }
    : { code: 'request_failed' };
}

export async function runAcceptance({ request, runKey }) {
  const report = { ok: false, dirtyFixture: false, steps: [] };
  let scope;
  let buildingId;
  let roomId;
  let itemId;
  async function guard() {
    const data = await request('/api/mobile/bootstrap');
    requireCheck(
      data.apiVersion === MOBILE_API_VERSION &&
        data.role === 'owner' &&
        data.organization?.name === ORG &&
        data.user?.email === QA_ADMIN_EMAIL &&
        data.onboarding?.state === 'ready' &&
        data.onboarding.organizationId === data.organization.id,
      'qa_owner_required',
    );
    id(data.user.id);
    id(data.organization.id);
    if (scope)
      requireCheck(
        scope.userId === data.user.id && scope.orgId === data.organization.id,
        'scope_changed',
      );
    else scope = { userId: data.user.id, orgId: data.organization.id };
    return data;
  }
  async function mutate(path, method, body, key) {
    await guard();
    const init = { method, body, ...(key ? { key } : {}) };
    try {
      return await request(path, init);
    } catch (error) {
      // Only retry an uncertain durable write, with the SAME key and a fresh tenant check.
      if (
        !key ||
        !(error instanceof CheckFailure) ||
        !(error.code === 'network_failed' || error.status >= 500)
      )
        throw error;
      await guard();
      return request(path, init);
    }
  }
  async function check(name, action) {
    try {
      await action();
      report.steps.push({ name, status: 'passed' });
      return true;
    } catch (error) {
      report.steps.push({ name, status: 'failed', ...safeFailure(error) });
      return false;
    }
  }
  async function detail(expectedQuantity) {
    const data = await request(`/api/mobile/inventory/${id(itemId)}`);
    requireCheck(
      data.item?.id === itemId &&
        data.item?.displayName === ITEM &&
        data.item?.room?.id === roomId &&
        data.item?.building?.id === buildingId,
      'fixture_scope_mismatch',
    );
    if (expectedQuantity !== undefined)
      requireCheck(data.item.quantityOnHand === expectedQuantity, 'unexpected_count');
    return data.item;
  }
  async function readQr() {
    const qr = await request(`/api/mobile/rooms/${id(roomId)}/qr`);
    requireCheck(
      qr.roomId === roomId && typeof qr.enabled === 'boolean' && typeof qr.revision === 'string',
      'invalid_qr',
    );
    return qr;
  }
  if (!(await check('identity', guard))) return report;
  // Independent persistence seam check, even when the inventory fixture is unavailable.
  await check('notification-persistence', async () => {
    const before = await request('/api/mobile/notification-rules');
    requireCheck(
      PREFS.every((key) => typeof before[key] === 'boolean'),
      'invalid_preferences',
    );
    const sameValues = Object.fromEntries(PREFS.map((key) => [key, before[key]]));
    let saveFailure;
    try {
      await mutate('/api/mobile/notification-rules', 'PATCH', sameValues);
    } catch (error) {
      saveFailure = error;
    }
    const after = await request('/api/mobile/notification-rules');
    requireCheck(
      PREFS.every((key) => after[key] === before[key]),
      'preferences_changed',
    );
    report.steps.push({ name: 'notification-readback', status: 'passed' });
    if (saveFailure) throw saveFailure;
  });
  const ready = await check('fixture', async () => {
    const data = await guard();
    requireCheck(
      data.capabilities?.atomic_scan_commit &&
        data.capabilities?.item_edit &&
        data.capabilities?.onboarding_capture,
      'capability_unavailable',
    );
    const locations = await request('/api/mobile/locations');
    // The API represents its synthetic "No building" grouping with id:null.
    // Real building names are editable, so select only an unambiguous real row.
    const buildings = locations.buildings.filter((b) => b.id !== null);
    report.fixtureDiscovery = {
      realBuildingCount: buildings.length,
      exactNameMatchCount: buildings.filter((b) => b.name === BUILDING).length,
    };
    requireCheck(buildings.length === 1, 'single_qa_building_required');
    buildingId = buildings[0].id;
    id(buildingId);
    const matches = locations.buildings.flatMap((b) => b.rooms).filter((r) => r.name === ROOM);
    requireCheck(matches.length <= 1, 'ambiguous_fixture');
    if (matches.length === 1) {
      requireCheck(
        matches[0].buildingId === buildingId && matches[0].reservedKind === null,
        'fixture_scope_mismatch',
      );
      roomId = matches[0].id;
    } else {
      const created = await mutate(
        '/api/mobile/locations',
        'POST',
        { action: 'create_room', name: ROOM, buildingId },
        `pm511-fixture-v1:${scope.orgId}:room`,
      );
      roomId = created.id;
      const refreshed = await request('/api/mobile/locations');
      const rooms = refreshed.buildings.flatMap((b) => b.rooms).filter((r) => r.name === ROOM);
      requireCheck(
        rooms.length === 1 && rooms[0].id === roomId && rooms[0].buildingId === buildingId,
        'fixture_scope_mismatch',
      );
    }
    const inventory = await request(`/api/mobile/inventory?room=${id(roomId)}&limit=100`);
    // A dedicated room must not silently adopt someone else's stock or hide a duplicate on page 2.
    requireCheck(
      inventory.nextCursor === null &&
        inventory.items.length <= 1 &&
        inventory.total === inventory.items.length &&
        inventory.items.every((i) => i.displayName === ITEM && i.room?.id === roomId),
      'ambiguous_fixture',
    );
    if (inventory.items.length === 0) {
      const created = await mutate(
        '/api/mobile/inventory',
        'POST',
        { room_id: roomId, lines: [{ display_name: ITEM, quantity: 10 }] },
        `pm511-fixture-v1:${scope.orgId}:${roomId}:item`,
      );
      requireCheck(
        created.lines_applied === 1 && created.item_ids?.length === 1,
        'invalid_create_receipt',
      );
      itemId = created.item_ids[0];
    } else itemId = inventory.items[0].id;
    const current = await detail(10);
    // Completing a missing target is safe; a changed existing balance or target needs review.
    requireCheck(current.par === null || current.par === 10, 'unexpected_target');
    if (current.par === null)
      await mutate(`/api/mobile/inventory/${id(itemId)}`, 'PATCH', { reorder_point: 10 });
    requireCheck((await detail(10)).par === 10, 'unexpected_target');
    let qr = await readQr();
    if (qr.url === null) {
      await mutate(`/api/mobile/rooms/${id(roomId)}/qr`, 'POST', {});
      qr = await readQr();
    }
    requireCheck(qr.enabled && typeof qr.url === 'string' && qr.url.length > 0, 'qr_not_ready');
  });
  if (!ready) return report;

  await check('count-roundtrip', async () => {
    let changeId;
    let attempted = false;
    try {
      await detail(10);
      attempted = true;
      const receipt = await mutate(
        '/api/mobile/scan/commit',
        'POST',
        { room_id: roomId, lines: [{ inventory_item_id: itemId, counted_quantity: 11 }] },
        `pm511-acceptance:${runKey}:count`,
      );
      const applied = receipt.applied?.[0];
      requireCheck(
        receipt.room_id === roomId &&
          receipt.line_count === 1 &&
          receipt.applied.length === 1 &&
          applied.inventory_item_id === itemId &&
          applied.previous_quantity === 10 &&
          applied.counted_quantity === 11,
        'invalid_count_receipt',
      );
      changeId = applied.change_id;
      id(changeId);
      await detail(11);
      await mutate(`/api/mobile/inventory/changes/${id(changeId)}/undo`, 'POST', {});
      await detail(10);
    } finally {
      if (attempted) {
        // Only undo the exact receipt from this run, never reset a count or guess a recent event.
        try {
          const current = await detail();
          if (current.quantityOnHand === 11 && changeId) {
            try {
              await mutate(`/api/mobile/inventory/changes/${id(changeId)}/undo`, 'POST', {});
            } catch {
              /* A lost undo response is resolved only by the readback below. */
            }
          }
          await detail(10);
          report.steps.push({ name: 'count-restored', status: 'passed' });
        } catch (error) {
          report.dirtyFixture = true;
          report.steps.push({ name: 'count-restored', status: 'failed', ...safeFailure(error) });
        }
      }
    }
  });
  if (report.dirtyFixture) return report;

  await check('qr-roundtrip', async () => {
    const baseline = await readQr();
    requireCheck(baseline.enabled && baseline.url, 'qr_not_ready');
    try {
      await mutate(`/api/mobile/rooms/${id(roomId)}/qr`, 'PATCH', {
        action: 'disable',
        expectedRevision: baseline.revision,
      });
      const disabled = await readQr();
      requireCheck(!disabled.enabled && disabled.url === baseline.url, 'qr_disable_failed');
      await mutate(`/api/mobile/rooms/${id(roomId)}/qr`, 'PATCH', {
        action: 'enable',
        expectedRevision: disabled.revision,
      });
      const enabled = await readQr();
      requireCheck(enabled.enabled && enabled.url === baseline.url, 'qr_enable_failed');
    } finally {
      try {
        const current = await readQr();
        requireCheck(current.url === baseline.url, 'qr_changed_concurrently');
        if (!current.enabled)
          await mutate(`/api/mobile/rooms/${id(roomId)}/qr`, 'PATCH', {
            action: 'enable',
            expectedRevision: current.revision,
          });
        const restored = await readQr();
        requireCheck(restored.enabled && restored.url === baseline.url, 'qr_enable_failed');
        report.steps.push({ name: 'qr-restored', status: 'passed' });
      } catch (error) {
        report.dirtyFixture = true;
        report.steps.push({ name: 'qr-restored', status: 'failed', ...safeFailure(error) });
      }
    }
  });
  if (report.dirtyFixture) return report;

  report.ok = !report.dirtyFixture && report.steps.every((step) => step.status === 'passed');
  return report;
}

export async function runFromEnvironment(env, fetcher = fetch) {
  const api = new URL(env.EXPO_PUBLIC_API_BASE_URL);
  const auth = new URL(env.EXPO_PUBLIC_SUPABASE_URL);
  requireCheck(
    api.protocol === 'https:' &&
      auth.protocol === 'https:' &&
      !api.username &&
      !api.password &&
      !auth.username &&
      !auth.password &&
      env.QA_ADMIN_EMAIL === QA_ADMIN_EMAIL &&
      Boolean(env.QA_USER_PASSWORD) &&
      Boolean(env.EXPO_PUBLIC_SUPABASE_ANON_KEY),
    'configuration_required',
  );
  const authHeaders = {
    apikey: env.EXPO_PUBLIC_SUPABASE_ANON_KEY,
    'Content-Type': 'application/json',
  };
  let token;
  let report;
  async function json(url, init) {
    let response;
    try {
      response = await fetcher(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new CheckFailure('network_failed');
    }
    if (!response.ok) throw new CheckFailure('http_failed', response.status);
    try {
      return await response.json();
    } catch {
      throw new CheckFailure('invalid_response');
    }
  }
  try {
    const session = await json(new URL('/auth/v1/token?grant_type=password', auth), {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ email: QA_ADMIN_EMAIL, password: env.QA_USER_PASSWORD }),
    });
    requireCheck(typeof session.access_token === 'string', 'authentication_failed');
    token = session.access_token;
    const request = async (path, { method = 'GET', body, key } = {}) => {
      const init = {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          [MOBILE_API_VERSION_HEADER]: String(MOBILE_API_VERSION),
          ...(key ? { 'X-Client-Request-Id': key } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      };
      const envelope = await json(new URL(path, api), init);
      requireCheck(envelope.ok === true && envelope.data !== undefined, 'invalid_envelope');
      return envelope.data;
    };
    report = await runAcceptance({
      request,
      runKey: `${env.GITHUB_RUN_ID ?? randomUUID()}:${env.GITHUB_RUN_ATTEMPT ?? '1'}`,
    });
  } catch (error) {
    report = {
      ok: false,
      dirtyFixture: false,
      steps: [{ name: 'runner', status: 'failed', ...safeFailure(error) }],
    };
  } finally {
    if (token) {
      // Close only this diagnostic's session, never other QA/reviewer sessions.
      try {
        const response = await fetcher(new URL('/auth/v1/logout?scope=local', auth), {
          method: 'POST',
          headers: { ...authHeaders, Authorization: `Bearer ${token}` },
          redirect: 'error',
          signal: AbortSignal.timeout(20_000),
        });
        requireCheck(response.ok, 'probe_logout_failed');
      } catch (error) {
        report.ok = false;
        report.steps.push({ name: 'probe-logout', status: 'failed', ...safeFailure(error) });
      }
    }
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let report;
  try {
    report = await runFromEnvironment(process.env);
  } catch (error) {
    report = {
      ok: false,
      dirtyFixture: false,
      steps: [{ name: 'runner', status: 'failed', ...safeFailure(error) }],
    };
  }
  const output = process.argv[2];
  requireCheck(Boolean(output), 'report_path_required');
  await mkdir(dirname(output), { recursive: true });
  const safeJson = JSON.stringify(report, null, 2) + '\n';
  await writeFile(output, safeJson, 'utf8');
  process.stdout.write(safeJson);
  process.exitCode = report.ok ? 0 : 1;
}
