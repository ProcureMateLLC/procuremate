import { billingSchema, createBillingSession, loadBilling } from '../billing';
import { apiRequest } from '../client';

jest.mock('../client', () => ({ apiRequest: jest.fn() }));
const request = jest.mocked(apiRequest);
const legacy = {
  status: 'trialing',
  trialEndsAt: 'October 1, 2026',
  locationCount: 3,
  monthlyUsd: 250,
  hasPaymentMethod: false,
  action: { kind: 'checkout', label: 'Add payment method', secondaryPortal: false },
  terms: [{ label: 'What you pay', detail: 'Current supplied terms' }],
};
const details = {
  plan: 'pro' as const,
  planName: 'Pro',
  includedCameras: 1,
  extraCameras: 2,
  portalAvailable: true,
  planChangeAllowed: true,
  planChangeBlockedReason: null,
  disclosureVersion: 'server-copy-version',
};

beforeEach(() => request.mockReset());

it('opts into current billing fields and forwards cancellation', async () => {
  const signal = new AbortController().signal;
  await loadBilling({ signal });
  expect(request).toHaveBeenCalledWith('/api/mobile/billing?details=1', billingSchema, { signal });
});

it('reads older responses without inventing plan or camera fields', () => {
  expect(billingSchema.parse(legacy).details).toBeUndefined();
  expect(billingSchema.parse({ ...legacy, details }).details).toEqual(details);
  expect(() => billingSchema.parse({ ...legacy, details: { ...details, plan: 'free' } })).toThrow();
});

it('sends the exact supplied selection and consent version to hosted checkout', async () => {
  await createBillingSession('checkout', details);
  expect(request).toHaveBeenCalledWith('/api/mobile/billing/checkout', expect.anything(), {
    method: 'POST',
    body: {
      mode: 'hosted',
      acceptedDisclosure: true,
      plan: 'pro',
      extraCameras: 2,
      disclosureVersion: 'server-copy-version',
    },
  });
});

it('requires a refresh instead of inferring checkout terms for an older response', async () => {
  await expect(createBillingSession('checkout')).rejects.toThrow('Refresh billing');
  expect(request).not.toHaveBeenCalled();
});

it('opens the existing portal without creating a subscription or posting consent', async () => {
  await createBillingSession('portal');
  expect(request).toHaveBeenCalledWith('/api/mobile/billing/portal', expect.anything(), {
    method: 'POST',
    body: {},
  });
});
