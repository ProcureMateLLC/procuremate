import { toAuthCallbackSystemPath } from '../../auth/callback';
import { ids } from '../../../test/tracking-fixtures';
import { NativeIntentController, routerHrefToPath, toLandedNativePath } from '../native-intent';
import type { PendingNativeIntentStore } from '../pending-native-intent';

jest.mock('@react-native-async-storage/async-storage', () =>
  jest.requireActual('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../../auth/client', () => ({
  authClient: { auth: { exchangeCodeForSession: jest.fn() } },
}));

const trackIntentCases = [
  [`inventory/item/${ids.item}`, `/track/item/${ids.item}`],
  [`inventory/room/${ids.room}`, `/track/room/${ids.room}`],
  [`inventory/review/camera_event/${ids.camera}`, `/track/review/camera_event/${ids.camera}`],
  [
    `inventory/review/inference_result/${ids.inference}`,
    `/track/review/inference_result/${ids.inference}`,
  ],
  ['inventory?tab=rooms', '/track?tab=rooms'],
] as const;
const externalPrefixes = ['procuremate://', 'https://www.procuremateai.com/'] as const;
const landedReportingCases = [
  ['timeline', '/timeline'],
  ['reports', '/reports'],
  ['reports/usage', '/reports/usage'],
  ['reports/savings', '/reports/savings'],
  ['reports/spend', '/reports/spend'],
  ['reports/suppliers', '/reports/suppliers'],
] as const;
const landedRequestCases = [
  ['requests', '/requests'],
  [`requests/${ids.item}`, `/requests/${ids.item}`],
] as const;
const landedReceivingCases = [
  ['receiving', '/receiving'],
  [`receiving/${ids.item}`, `/receiving/${ids.item}`],
] as const;
const landedArgusCases = [['argus', '/argus']] as const;
const landedNotificationCases = [
  ['notifications', '/notifications'],
  [`notifications/${ids.item}`, `/notifications/${ids.item}`],
] as const;
const landedAccountCases = [
  ['profile', '/profile'],
  ['settings', '/settings'],
] as const;
const landedInvoiceCases = [
  ['invoices', '/invoices'],
  [`invoices/${ids.item}`, `/invoices/${ids.item}`],
] as const;
const rawTraversalUrls = [
  'https://www.procuremateai.com/requests/../timeline',
  'https://www.procuremateai.com/requests/%2e%2e/timeline',
  'https://www.procuremateai.com/requests/%2E./timeline',
  'https://www.procuremateai.com/requests/.%2e/timeline',
  'https://www.procuremateai.com/requests\\..\\timeline',
  'https://www.procuremateai.com\\requests\\..\\timeline',
  'procuremate://requests/../timeline',
  'https://www.procuremateai.com/receiving/../timeline',
  'https://www.procuremateai.com/receiving/%2e%2e/timeline',
  'procuremate://receiving/../timeline',
  'https://www.procuremateai.com/invoices/../timeline',
  'https://www.procuremateai.com/invoices/%2e%2e/timeline',
  'procuremate://invoices/../timeline',
] as const;

describe('native product ingress', () => {
  let store: jest.Mocked<PendingNativeIntentStore>;
  let controller: NativeIntentController;

  beforeEach(() => {
    store = {
      beginDelivery: jest.fn().mockResolvedValue(null),
      peek: jest.fn().mockResolvedValue(null),
      stage: jest.fn().mockResolvedValue(true),
      subscribe: jest.fn().mockReturnValue(() => undefined),
      take: jest.fn().mockResolvedValue(null),
    };
    controller = new NativeIntentController(store);
  });

  it.each([
    'procuremate://inventory?tab=%E0%A4',
    'https://www.procuremateai.com/inventory?tab=%FF%FE',
    'procuremate://auth/callback?code=%E0%A4',
    'procuremate://inventory?%FF=rooms',
    `procuremate://inventory?tab=${'a'.repeat(8192)}`,
  ])('rejects unsafe decoding input before resolving or staging a native URL', async (path) => {
    const resolvePath = jest.fn().mockReturnValue('/track');
    controller = new NativeIntentController(store, resolvePath);
    controller.setDeliveryMode('direct');
    await expect(controller.redirectSystemPath({ path, initial: true })).resolves.toBe('/');
    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBeNull();
    expect(resolvePath).not.toHaveBeenCalled();
    expect(store.stage).not.toHaveBeenCalled();
  });

  it.each(
    externalPrefixes.flatMap((prefix) =>
      trackIntentCases.map(([external, internal]) => [`${prefix}${external}`, internal] as const),
    ),
  )('stages cold Track URL %s and leaves bootstrap at root for %s', async (path, expected) => {
    controller.setDeliveryMode('hold');

    await expect(controller.redirectSystemPath({ path, initial: true })).resolves.toBe('/');
    expect(store.stage).toHaveBeenCalledWith(path);
    expect(toLandedNativePath(path)).toBe(expected);
  });

  it.each(trackIntentCases)('routes warm-ready Track URL %s directly', async (external, target) => {
    controller.setDeliveryMode('direct');

    await expect(
      controller.redirectSystemPath({ path: `procuremate://${external}`, initial: false }),
    ).resolves.toBe(target);
    expect(store.stage).not.toHaveBeenCalled();
    expect(store.take).not.toHaveBeenCalled();
  });

  it('holds a warm Track URL while the session is not ready', async () => {
    const path = `procuremate://inventory/item/${ids.item}`;
    controller.setDeliveryMode('hold');

    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBeNull();
    expect(store.stage).toHaveBeenCalledWith(path);
  });

  it.each(['/', 'procuremate://buy', 'procuremate://scan', 'not a URL'])(
    'does not enable an unlanded or invalid feature URL %s',
    async (path) => {
      await expect(controller.redirectSystemPath({ path, initial: true })).resolves.toBe('/');
      await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBeNull();
      expect(store.stage).not.toHaveBeenCalled();
    },
  );

  it.each(
    externalPrefixes.flatMap((prefix) =>
      landedAccountCases.map(([external, target]) => [`${prefix}${external}`, target] as const),
    ),
  )('lands exact Profile and Settings route %s', async (path, target) => {
    controller.setDeliveryMode('direct');
    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBe(target);
  });

  it.each(
    externalPrefixes.flatMap((prefix) =>
      landedNotificationCases.map(
        ([external, target]) => [`${prefix}${external}`, target] as const,
      ),
    ),
  )(
    'enables exact cold and warm delivery after Notifications route %s lands',
    async (path, target) => {
      controller.setDeliveryMode('hold');
      await expect(controller.redirectSystemPath({ path, initial: true })).resolves.toBe('/');
      expect(store.stage).toHaveBeenLastCalledWith(path);
      expect(toLandedNativePath(path)).toBe(target);

      store.stage.mockClear();
      controller.setDeliveryMode('direct');
      await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBe(target);
      expect(store.stage).not.toHaveBeenCalled();
    },
  );

  it.each([
    'procuremate://notifications?filter=unread',
    'procuremate://notifications/not-a-uuid',
    `procuremate://notifications/${ids.item}/extra`,
    `procuremate://notifications/${ids.item}%2Fextra`,
    `https://www.procuremateai.com/notifications/${ids.item}#latest`,
  ])('rejects malformed Notifications URL %s', async (path) => {
    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBeNull();
    expect(store.stage).not.toHaveBeenCalled();
  });

  it.each(
    externalPrefixes.flatMap((prefix) =>
      landedInvoiceCases.map(([external, target]) => [`${prefix}${external}`, target] as const),
    ),
  )('enables exact cold and warm delivery after Invoices route %s lands', async (path, target) => {
    controller.setDeliveryMode('hold');
    await expect(controller.redirectSystemPath({ path, initial: true })).resolves.toBe('/');
    expect(store.stage).toHaveBeenLastCalledWith(path);
    expect(toLandedNativePath(path)).toBe(target);

    store.stage.mockClear();
    controller.setDeliveryMode('direct');
    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBe(target);
    expect(store.stage).not.toHaveBeenCalled();
  });

  it.each([
    'procuremate://invoices?status=pending',
    'procuremate://invoices/not-a-uuid',
    `procuremate://invoices/${ids.item}/extra`,
    `procuremate://invoices/${ids.item}%2Fextra`,
    `procuremate://invoices/${ids.item}%5Cextra`,
    `https://www.procuremateai.com/invoices/${ids.item}#latest`,
  ])('rejects malformed Invoices URL %s', async (path) => {
    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBeNull();
    expect(store.stage).not.toHaveBeenCalled();
  });

  it.each(
    externalPrefixes.flatMap((prefix) =>
      landedArgusCases.map(([external, target]) => [`${prefix}${external}`, target] as const),
    ),
  )('enables exact cold and warm delivery after the Argus route %s lands', async (path, target) => {
    controller.setDeliveryMode('hold');
    await expect(controller.redirectSystemPath({ path, initial: true })).resolves.toBe('/');
    expect(store.stage).toHaveBeenLastCalledWith(path);
    expect(toLandedNativePath(path)).toBe(target);

    store.stage.mockClear();
    controller.setDeliveryMode('direct');
    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBe(target);
    expect(store.stage).not.toHaveBeenCalled();
  });

  it.each([
    'procuremate://argus?prompt=stock',
    'procuremate://argus#latest',
    'procuremate://argus/thread-id',
    'https://www.procuremateai.com/argus?prompt=stock',
    'https://www.procuremateai.com/argus/thread-id',
  ])('rejects malformed or broader Argus URL %s', async (path) => {
    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBeNull();
    expect(store.stage).not.toHaveBeenCalled();
  });

  it.each(rawTraversalUrls)(
    'does not stage or deliver raw traversal URL %s in any delivery mode',
    async (path) => {
      controller.setDeliveryMode('hold');
      await expect(controller.redirectSystemPath({ path, initial: true })).resolves.toBe('/');
      await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBeNull();

      controller.setDeliveryMode('direct');
      await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBeNull();

      expect(toLandedNativePath(path)).toBeNull();
      expect(store.stage).not.toHaveBeenCalled();
    },
  );

  it.each(
    externalPrefixes.flatMap((prefix) =>
      landedReportingCases.map(([external, target]) => [`${prefix}${external}`, target] as const),
    ),
  )('enables cold and warm delivery after reporting route %s lands', async (path, target) => {
    controller.setDeliveryMode('hold');
    await expect(controller.redirectSystemPath({ path, initial: true })).resolves.toBe('/');
    expect(store.stage).toHaveBeenLastCalledWith(path);
    expect(toLandedNativePath(path)).toBe(target);

    store.stage.mockClear();
    controller.setDeliveryMode('direct');
    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBe(target);
    expect(store.stage).not.toHaveBeenCalled();
  });

  it.each(
    externalPrefixes.flatMap((prefix) =>
      landedRequestCases.map(([external, target]) => [`${prefix}${external}`, target] as const),
    ),
  )('enables exact cold and warm delivery after Requests route %s lands', async (path, target) => {
    controller.setDeliveryMode('hold');
    await expect(controller.redirectSystemPath({ path, initial: true })).resolves.toBe('/');
    expect(store.stage).toHaveBeenLastCalledWith(path);
    expect(toLandedNativePath(path)).toBe(target);

    store.stage.mockClear();
    controller.setDeliveryMode('direct');
    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBe(target);
    expect(store.stage).not.toHaveBeenCalled();
  });

  it.each([
    'procuremate://requests/not-a-uuid',
    `procuremate://requests/${ids.item}/extra`,
    'https://www.procuremateai.com/requests?status=open',
  ])('rejects malformed Requests URL %s', async (path) => {
    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBeNull();
    expect(store.stage).not.toHaveBeenCalled();
  });

  it.each(
    externalPrefixes.flatMap((prefix) =>
      landedReceivingCases.map(([external, target]) => [`${prefix}${external}`, target] as const),
    ),
  )('enables exact cold and warm delivery after Receiving route %s lands', async (path, target) => {
    controller.setDeliveryMode('hold');
    await expect(controller.redirectSystemPath({ path, initial: true })).resolves.toBe('/');
    expect(store.stage).toHaveBeenLastCalledWith(path);
    expect(toLandedNativePath(path)).toBe(target);

    store.stage.mockClear();
    controller.setDeliveryMode('direct');
    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBe(target);
    expect(store.stage).not.toHaveBeenCalled();
  });

  it.each([
    'procuremate://receiving/not-a-uuid',
    `procuremate://receiving/${ids.item}/extra`,
    `procuremate://receiving/${ids.item}%2Fextra`,
    `procuremate://receiving/${ids.item}%5Cextra`,
    'https://www.procuremateai.com/receiving?status=open',
    `https://www.procuremateai.com/receiving/${ids.item}#latest`,
  ])('rejects malformed Receiving URL %s', async (path) => {
    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBeNull();
    expect(store.stage).not.toHaveBeenCalled();
  });

  it.each([
    'procuremate://reports/export',
    'procuremate://reports/usage?format=csv',
    'https://www.procuremateai.com/reports/unknown',
  ])('rejects an unlanded reporting URL %s', async (path) => {
    await expect(controller.redirectSystemPath({ path, initial: false })).resolves.toBeNull();
    expect(store.stage).not.toHaveBeenCalled();
  });

  it('normalizes auth callbacks without staging them', async () => {
    const callback =
      'procuremate://auth/callback?code=one-time&sb_flow_id=11111111111111111111111111111111';

    await expect(controller.redirectSystemPath({ path: callback, initial: true })).resolves.toBe(
      '/auth/callback?code=one-time&sb_flow_id=11111111111111111111111111111111',
    );
    expect(toAuthCallbackSystemPath(callback)).toBe(
      '/auth/callback?code=one-time&sb_flow_id=11111111111111111111111111111111',
    );
    expect(store.stage).not.toHaveBeenCalled();
  });

  it('fails closed when storage rejects rather than throwing into Expo Router', async () => {
    store.stage.mockRejectedValueOnce(new Error('storage unavailable'));

    await expect(
      controller.redirectSystemPath({
        path: `procuremate://inventory/item/${ids.item}`,
        initial: true,
      }),
    ).resolves.toBe('/');
  });

  it('serializes an already-validated router href without widening the allowlist', () => {
    expect(routerHrefToPath({ pathname: '/track', params: { tab: 'needs_review' } })).toBe(
      '/track?tab=needs_review',
    );
    expect(routerHrefToPath({ pathname: `/track/item/${ids.item}` })).toBe(
      `/track/item/${ids.item}`,
    );
  });
});
