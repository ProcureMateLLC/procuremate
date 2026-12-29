import type { OnboardingStep } from './schema';

/**
 * The one place the six onboarding routes' order lives, so every route's
 * forward/back reconciliation reads from the same list instead of six
 * hand-written if/else chains that could silently drift out of step.
 */
export const ONBOARDING_STEP_ORDER: readonly OnboardingStep[] = [
  'facility',
  'buildings',
  'rooms',
  'volume',
  'confirm',
  'items',
];

/**
 * `items` (capturing on-hand stock room by room) only ships when the mobile
 * capability `onboarding_capture` is on -- see
 * apps/web/lib/mobile/bootstrap.ts. With it off, the flow ends at `confirm`;
 * callers that need "what step follows confirm" read this instead of
 * assuming `items` is always next.
 */
export function onboardingStepOrder(itemsCaptureEnabled: boolean): readonly OnboardingStep[] {
  return itemsCaptureEnabled
    ? ONBOARDING_STEP_ORDER
    : ONBOARDING_STEP_ORDER.filter((step) => step !== 'items');
}

const STEP_PATHS: Readonly<Record<OnboardingStep, string>> = {
  facility: '/(onboarding)/facility',
  buildings: '/(onboarding)/buildings',
  rooms: '/(onboarding)/rooms',
  volume: '/(onboarding)/volume',
  confirm: '/(onboarding)/confirm',
  items: '/(onboarding)/items',
};

export function onboardingStepPath(step: OnboardingStep): string {
  return STEP_PATHS[step];
}
