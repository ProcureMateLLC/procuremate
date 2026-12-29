import { ALL_VERTICALS } from '@procuremate/shared-types';

import { apiRequest } from '../../../lib/api/client';
import {
  confirmOnboarding,
  describeOnboardingProblem,
  loadOnboardingOptions,
  onboardingOptionsSchema,
} from '../api';
import { initialOnboardingDraft } from '../state';

jest.mock('../../../lib/api/client', () => ({
  apiRequest: jest.fn(),
}));

const apiRequestMock = jest.mocked(apiRequest);

beforeEach(() => {
  jest.clearAllMocks();
});

it('accepts every current shared vertical without carrying a stale local enum', () => {
  for (const vertical of ALL_VERTICALS) {
    expect(
      onboardingOptionsSchema.safeParse({
        facilityTypes: [
          {
            id: `facility-${vertical}`,
            label: vertical,
            vertical,
            locationSuggestions: ['Main storage'],
            activityPrompt: null,
            activityUnit: null,
          },
        ],
      }).success,
    ).toBe(true);
  }
});

it('loads facility choices from the authenticated mobile endpoint', async () => {
  const payload = { facilityTypes: [] };
  apiRequestMock.mockResolvedValue(payload);

  await expect(loadOnboardingOptions()).resolves.toBe(payload);
  expect(apiRequestMock).toHaveBeenCalledWith('/api/mobile/onboarding', onboardingOptionsSchema);
});

it('confirms the normalized draft, buildings and all, once through the standard API client', async () => {
  apiRequestMock.mockResolvedValue({ organizationId: 'org-1', failedBuildings: [] });
  const draft = {
    ...initialOnboardingDraft,
    facilityTypeId: 'assisted_living',
    facilityName: '  Maple Grove  ',
    buildings: [
      { name: '  Main building  ', rooms: ['  Main supply room  ', 'Kitchen'] },
      { name: 'Warehouse', rooms: ['Bulk storage'] },
    ],
    volume: { value: '42', noun: 'residents', period: 'day' as const },
  };

  await expect(confirmOnboarding(draft, 'confirm-key')).resolves.toEqual({
    organizationId: 'org-1',
    failedBuildings: [],
  });
  expect(apiRequestMock).toHaveBeenCalledWith('/api/mobile/onboarding', expect.anything(), {
    method: 'POST',
    idempotencyKey: 'confirm-key',
    body: {
      facilityTypeId: 'assisted_living',
      facilityName: 'Maple Grove',
      buildings: [
        { name: 'Main building', rooms: ['Main supply room', 'Kitchen'] },
        { name: 'Warehouse', rooms: ['Bulk storage'] },
      ],
      dailyVolume: 42,
    },
  });
});

it('omits dailyVolume from the confirm body when the volume step was skipped', async () => {
  apiRequestMock.mockResolvedValue({ organizationId: 'org-1', failedBuildings: [] });
  const draft = {
    ...initialOnboardingDraft,
    facilityTypeId: 'assisted_living',
    facilityName: 'Maple Grove',
    buildings: [{ name: 'Main building', rooms: ['Pantry'] }],
  };

  await confirmOnboarding(draft, 'confirm-key');

  expect(apiRequestMock).toHaveBeenCalledWith(
    '/api/mobile/onboarding',
    expect.anything(),
    expect.objectContaining({
      body: expect.not.objectContaining({ dailyVolume: expect.anything() }),
    }),
  );
});

it('rejects a blank building name locally as a typed validation problem', async () => {
  await expect(
    confirmOnboarding({
      ...initialOnboardingDraft,
      facilityTypeId: 'assisted_living',
      facilityName: 'Maple Grove',
      buildings: [{ name: '  ', rooms: ['Pantry'] }],
    }),
  ).rejects.toEqual({
    kind: 'validation',
    status: 422,
    message: 'Give every building a unique name and at least one room.',
  });
  expect(apiRequestMock).not.toHaveBeenCalled();
});

it('rejects a building with no rooms locally', async () => {
  await expect(
    confirmOnboarding({
      ...initialOnboardingDraft,
      facilityTypeId: 'assisted_living',
      facilityName: 'Maple Grove',
      buildings: [{ name: 'Main building', rooms: [] }],
    }),
  ).rejects.toEqual({
    kind: 'validation',
    status: 422,
    message: 'Give every building a unique name and at least one room.',
  });
  expect(apiRequestMock).not.toHaveBeenCalled();
});

it.each([
  [
    { kind: 'incompatible', status: 409, message: 'old' },
    { message: 'Update ProcureMate to continue.', reconcileSession: false, retryable: false },
  ],
  [
    { kind: 'unauthorized', status: 401, message: 'expired' },
    {
      message: 'Your session changed. Checking your account…',
      reconcileSession: true,
      retryable: false,
    },
  ],
  [
    { kind: 'validation', status: 422, message: 'Choose at least one location' },
    { message: 'Choose at least one location', reconcileSession: false, retryable: true },
  ],
  [
    { kind: 'offline', message: 'offline' },
    {
      message: 'You appear to be offline. Reconnect and try again.',
      reconcileSession: false,
      retryable: true,
    },
  ],
  [
    { kind: 'server', status: 500, message: 'server' },
    {
      message: 'ProcureMate could not complete setup. Try again.',
      reconcileSession: false,
      retryable: true,
    },
  ],
] as const)('maps the existing typed API problem %# for onboarding', (problem, expected) => {
  expect(describeOnboardingProblem(problem)).toEqual(expected);
});
