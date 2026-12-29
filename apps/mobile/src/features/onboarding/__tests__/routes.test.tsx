import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';

import BuildingsRoute from '../../../../app/(onboarding)/buildings';
import ConfirmRoute from '../../../../app/(onboarding)/confirm';
import ItemsRoute from '../../../../app/(onboarding)/items';
import RoomsRoute from '../../../../app/(onboarding)/rooms';
import { confirmOnboarding } from '../api';
import { useOnboarding } from '../onboarding-provider';
import { initialOnboardingDraft } from '../state';
import type { OnboardingDraft, OnboardingStep } from '../schema';
import type { SessionBootstrapState } from '../../../providers/session-bootstrap-provider';

const mockReplace = jest.fn();
const mockParams: { organizationId?: string } = { organizationId: 'org-1' };
const facilityType = {
  id: 'assisted_living',
  label: 'Assisted living',
  vertical: 'nursing_home' as const,
  locationSuggestions: ['Pantry'],
  activityPrompt: null,
  activityUnit: null,
};

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({ replace: mockReplace }),
}));

jest.mock('../onboarding-provider', () => ({
  useOnboarding: jest.fn(),
}));

jest.mock('../onboarding-route-state', () => ({
  OnboardingRouteState: ({ children }: { children: ReactNode }) => children,
}));

jest.mock('../api', () => ({
  ...jest.requireActual('../api'),
  confirmOnboarding: jest.fn(),
}));

const mockRetry = jest.fn();
const mockUseSessionBootstrap = jest.fn();

jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => mockUseSessionBootstrap(),
}));

/** `onboarding_capture` defaults to false, matching the server default. */
function mockSessionBootstrap(onboardingCaptureEnabled = false) {
  const state: SessionBootstrapState = {
    status: 'onboarding',
    bootstrap: {
      apiVersion: MOBILE_API_VERSION,
      user: { id: 'user-1', email: 'user@example.com' },
      organization: null,
      role: null,
      onboarding: { state: 'needs_onboarding', user: { id: 'user-1', email: 'user@example.com' } },
      capabilities: {
        review_decision: false,
        atomic_scan_commit: false,
        atomic_receiving: false,
        push_ios: false,
        request_actions: false,
        internal_transfer: false,
        web_handoff: false,
        invoice_approval: false,
        onboarding_capture: onboardingCaptureEnabled,
        item_edit: false,
      },
      unreadNotifications: 0,
      serverTime: '2026-08-24T00:00:00.000Z',
    },
  };
  mockUseSessionBootstrap.mockReturnValue({ retry: mockRetry, state });
}

// Keeps the items route's room fetch deterministic and network-free; no test
// here drives it past its first render, so an empty room list is enough.
jest.mock('../../../lib/api/locations', () => ({
  loadLocations: jest.fn(async () => ({ buildings: [] })),
}));

function mockOnboarding(overrides: Partial<OnboardingDraft> & { step: OnboardingStep }) {
  jest.mocked(useOnboarding).mockReturnValue({
    checkpoint: jest.fn().mockResolvedValue(initialOnboardingDraft),
    clearDraft: jest.fn(),
    dispatch: jest.fn(),
    draft: {
      ...initialOnboardingDraft,
      facilityTypeId: facilityType.id,
      facilityName: 'Maple Grove',
      buildings: [{ name: 'Main building', rooms: ['Pantry'] }],
      ...overrides,
    },
    facilityTypes: [facilityType],
    loadProblem: null,
    loading: false,
    persistenceProblem: null,
    retryLoad: jest.fn(),
    retryPersistence: jest.fn(),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSessionBootstrap(false);
});

it('reconciles the rooms route after a retried checkpoint publishes confirm', async () => {
  mockOnboarding({ step: 'confirm' });

  await render(<RoomsRoute />);

  await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/(onboarding)/confirm'));
});

it('reconciles the confirmation route after a retried Back checkpoint publishes rooms', async () => {
  mockOnboarding({ step: 'rooms' });

  await render(<ConfirmRoute />);

  await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/(onboarding)/rooms'));
});

it('routes through buildings and rooms before items', async () => {
  mockOnboarding({ step: 'buildings' });

  const { getByText } = await render(<BuildingsRoute />);

  expect(getByText(/name each building/i)).toBeTruthy();
});

it('walks rooms one building at a time', async () => {
  mockOnboarding({ step: 'rooms' });

  const { getByText } = await render(<RoomsRoute />);

  expect(getByText(/main building/i)).toBeTruthy();
});

it('offers the typing escape hatch on the items screen when onboarding_capture is on', async () => {
  mockSessionBootstrap(true);
  mockOnboarding({ step: 'items' });

  const { getByText } = await render(<ItemsRoute />);

  expect(getByText(/type your items instead/i)).toBeTruthy();
});

it('never renders the items capture flow and finishes onboarding when onboarding_capture is off', async () => {
  mockSessionBootstrap(false);
  const clearDraft = jest.fn().mockResolvedValue(undefined);
  jest.mocked(useOnboarding).mockReturnValue({
    checkpoint: jest.fn(),
    clearDraft,
    dispatch: jest.fn(),
    draft: {
      ...initialOnboardingDraft,
      facilityTypeId: facilityType.id,
      facilityName: 'Maple Grove',
      buildings: [{ name: 'Main building', rooms: ['Pantry'] }],
      step: 'items',
    },
    facilityTypes: [facilityType],
    loadProblem: null,
    loading: false,
    persistenceProblem: null,
    retryLoad: jest.fn(),
    retryPersistence: jest.fn(),
  });

  const { queryByText } = await render(<ItemsRoute />);

  expect(queryByText(/type your items instead/i)).toBeNull();
  await waitFor(() => expect(clearDraft).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(mockRetry).toHaveBeenCalledTimes(1));
});

it('advances confirm to items when onboarding_capture is on', async () => {
  mockSessionBootstrap(true);
  mockOnboarding({ step: 'confirm' });
  jest
    .mocked(confirmOnboarding)
    .mockResolvedValue({ organizationId: 'org-1', failedBuildings: [] });

  await render(<ConfirmRoute />);
  await fireEvent.press(screen.getByRole('button', { name: 'Create workspace' }));

  await waitFor(() =>
    expect(mockReplace).toHaveBeenCalledWith({
      pathname: '/(onboarding)/items',
      params: { organizationId: 'org-1' },
    }),
  );
});

it('finishes onboarding at confirm without visiting items when onboarding_capture is off', async () => {
  mockSessionBootstrap(false);
  const clearDraft = jest.fn().mockResolvedValue(undefined);
  jest.mocked(useOnboarding).mockReturnValue({
    checkpoint: jest.fn(),
    clearDraft,
    dispatch: jest.fn(),
    draft: {
      ...initialOnboardingDraft,
      facilityTypeId: facilityType.id,
      facilityName: 'Maple Grove',
      buildings: [{ name: 'Main building', rooms: ['Pantry'] }],
      step: 'confirm',
    },
    facilityTypes: [facilityType],
    loadProblem: null,
    loading: false,
    persistenceProblem: null,
    retryLoad: jest.fn(),
    retryPersistence: jest.fn(),
  });
  jest
    .mocked(confirmOnboarding)
    .mockResolvedValue({ organizationId: 'org-1', failedBuildings: [] });

  await render(<ConfirmRoute />);
  await fireEvent.press(screen.getByRole('button', { name: 'Create workspace' }));

  await waitFor(() => expect(clearDraft).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(mockRetry).toHaveBeenCalledTimes(1));
  expect(mockReplace).not.toHaveBeenCalledWith(
    expect.objectContaining({ pathname: '/(onboarding)/items' }),
  );
});
