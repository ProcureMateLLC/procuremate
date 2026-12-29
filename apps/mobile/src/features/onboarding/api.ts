import { z } from 'zod';

import { apiRequest } from '../../lib/api/client';
import { isApiProblem, type ApiProblem } from '../../lib/api/envelope';
import type { OnboardingDraft } from './schema';
import { onboardingOptionsSchema } from './schema';
import {
  canConfirmOnboarding,
  canContinueFacility,
  dailyVolumeFromAnswer,
  normalizeLocationName,
} from './state';

export { onboardingOptionsSchema } from './schema';

const confirmationResponseSchema = z
  .object({
    organizationId: z.string().min(1),
    failedBuildings: z.array(z.string()),
    // Web-only bug fix (the confirm route now hands back every room it just
    // created instead of the client re-reading them): accept but don't rely
    // on it here — the handheld still loads its own room list separately
    // (see items-screen.tsx). Optional so an older/newer web response shape
    // never breaks `.strict()` parsing.
    createdRooms: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
  })
  .strict();

export type OnboardingConfirmation = z.infer<typeof confirmationResponseSchema>;
export type OnboardingProblemPresentation = Readonly<{
  message: string;
  reconcileSession: boolean;
  retryable: boolean;
}>;

export function loadOnboardingOptions() {
  return apiRequest('/api/mobile/onboarding', onboardingOptionsSchema);
}

/**
 * Sends `buildings` (Task 17 — `/api/mobile/onboarding` delegates unchanged
 * to the web confirm route from Task 7, which accepts this shape) instead of
 * the old flat `locationNames`. The volume answer, if the operator filled it
 * in, rides along as `dailyVolume` — confirm already applies it to the org in
 * the same transaction, so there is no separate call for it.
 */
export function confirmOnboarding(
  draft: OnboardingDraft,
  idempotencyKey?: string,
): Promise<OnboardingConfirmation> {
  if (!canConfirmOnboarding(draft) || draft.facilityTypeId === null) {
    return Promise.reject(localValidationProblem(draft));
  }

  const dailyVolume = dailyVolumeFromAnswer(draft.volume);
  const body = {
    facilityTypeId: draft.facilityTypeId,
    facilityName: draft.facilityName.trim(),
    buildings: draft.buildings.map((building) => ({
      name: normalizeLocationName(building.name),
      rooms: building.rooms.map(normalizeLocationName),
    })),
    ...(dailyVolume !== null ? { dailyVolume } : {}),
  };

  return apiRequest('/api/mobile/onboarding', confirmationResponseSchema, {
    method: 'POST',
    body,
    idempotencyKey,
  });
}

function localValidationProblem(draft: OnboardingDraft): ApiProblem {
  return {
    kind: 'validation',
    status: 422,
    message: canContinueFacility(draft)
      ? 'Give every building a unique name and at least one room.'
      : 'Complete every required onboarding field.',
  };
}

export function describeOnboardingProblem(
  error: unknown,
  operation: 'confirm' | 'options' = 'confirm',
): OnboardingProblemPresentation {
  if (!isApiProblem(error)) {
    return {
      message:
        operation === 'options'
          ? 'Could not load workspace setup. Try again.'
          : 'ProcureMate could not complete setup. Try again.',
      reconcileSession: false,
      retryable: true,
    };
  }

  switch (error.kind) {
    case 'incompatible':
      return {
        message: 'Update ProcureMate to continue.',
        reconcileSession: false,
        retryable: false,
      };
    case 'unauthorized':
      return {
        message: 'Your session changed. Checking your account…',
        reconcileSession: true,
        retryable: false,
      };
    case 'validation':
      return { message: error.message, reconcileSession: false, retryable: true };
    case 'offline':
    case 'timeout':
      return {
        message: 'You appear to be offline. Reconnect and try again.',
        reconcileSession: false,
        retryable: true,
      };
    case 'forbidden':
    case 'locked':
    case 'conflict':
    case 'not_found':
      return { message: error.message, reconcileSession: true, retryable: false };
    case 'rate_limited':
      return { message: error.message, reconcileSession: false, retryable: true };
    case 'server':
      return {
        message:
          operation === 'options'
            ? 'Could not load workspace setup. Try again.'
            : 'ProcureMate could not complete setup. Try again.',
        reconcileSession: false,
        retryable: true,
      };
    case 'aborted':
      return { message: error.message, reconcileSession: false, retryable: true };
  }
}
