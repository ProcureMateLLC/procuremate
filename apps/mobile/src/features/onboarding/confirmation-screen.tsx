import { useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { useAppTheme } from '../../theme/use-app-theme';
import {
  confirmOnboarding,
  describeOnboardingProblem,
  type OnboardingConfirmation,
  type OnboardingProblemPresentation,
} from './api';
import { OnboardingScreen } from './onboarding-screen';
import type { FacilityTypeOption, OnboardingDraft } from './schema';

type ConfirmationScreenProps = Readonly<{
  confirmAction?: (
    draft: OnboardingDraft,
    idempotencyKey?: string,
  ) => Promise<OnboardingConfirmation>;
  draft: OnboardingDraft;
  facilityType: FacilityTypeOption;
  onBack: () => void;
  onReconcileSession?: () => void;
  onSuccess: (confirmation: OnboardingConfirmation) => void | Promise<void>;
}>;

/**
 * Location Spec v1 §3 rebuild, mirrored onto the handheld — step 5 of 6.
 * Unlike web (which commits silently on Rooms' Continue), the handheld keeps
 * its existing review-before-create idiom: nothing is created until the
 * operator taps Create workspace here. `confirmOnboarding` now sends
 * `buildings` (Task 17) instead of the old flat `locationNames`.
 */
export function ConfirmationScreen({
  confirmAction = confirmOnboarding,
  draft,
  facilityType,
  onBack,
  onReconcileSession,
  onSuccess,
}: ConfirmationScreenProps) {
  const theme = useAppTheme();
  const [problem, setProblem] = useState<OnboardingProblemPresentation | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const idempotencyKey = useRef(createConfirmationKey());

  const submit = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setProblem(null);
    let confirmation: OnboardingConfirmation;
    try {
      confirmation = await confirmAction(draft, idempotencyKey.current);
    } catch (error) {
      const nextProblem = describeOnboardingProblem(error);
      setProblem(nextProblem);
      if (nextProblem.reconcileSession) onReconcileSession?.();
      inFlight.current = false;
      setSubmitting(false);
      return;
    }

    try {
      await onSuccess(confirmation);
    } catch {
      // Server success remains success. Local cleanup is best-effort.
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  return (
    <OnboardingScreen
      onBack={onBack}
      description="Check the details below. Nothing is created until you confirm."
      step={5}
      title="Ready to create your workspace"
    >
      <Card>
        <View style={styles.summary}>
          <Summary label="Workspace" value={draft.facilityName.trim()} />
          <Summary label="Facility type" value={facilityType.label} />
          <Summary
            label="Rooms"
            value={String(
              draft.buildings.reduce((total, building) => total + building.rooms.length, 0),
            )}
          />
          {draft.volume.value !== '' ? (
            <Summary
              label="Activity"
              value={`${draft.volume.value} ${draft.volume.noun} ${draft.volume.period === 'standing' ? '(standing count)' : `per ${draft.volume.period}`}`}
            />
          ) : null}
          {draft.buildings.map((building) => (
            <View key={building.name} style={styles.section}>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                {building.name.trim() === '' ? 'Untitled building' : building.name}
              </Text>
              {building.rooms.map((room) => (
                <Text
                  key={room.toLocaleLowerCase()}
                  style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
                >
                  {room}
                </Text>
              ))}
            </View>
          ))}
        </View>
      </Card>

      {problem === null ? null : (
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole="alert"
          style={[theme.typography.body, { color: theme.colors.critical }]}
        >
          {problem.message}
        </Text>
      )}

      <View style={styles.actions}>
        <View style={styles.action}>
          <Button disabled={submitting} label="Back" onPress={onBack} variant="quiet" />
        </View>
        <View style={styles.actionWide}>
          <Button
            disabled={problem !== null && !problem.retryable}
            label="Create workspace"
            loading={submitting}
            loadingLabel="Creating workspace"
            onPress={submit}
          />
        </View>
      </View>
    </OnboardingScreen>
  );
}

function Summary({ label, value }: Readonly<{ label: string; value: string }>) {
  const theme = useAppTheme();
  return (
    <View style={styles.section}>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>{label}</Text>
      <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>{value}</Text>
    </View>
  );
}

function createConfirmationKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `onboarding-${globalThis.crypto.randomUUID()}`;
  }
  return `onboarding-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

const styles = StyleSheet.create({
  action: {
    flex: 1,
  },
  actions: {
    flexDirection: 'row',
    gap: 12,
  },
  actionWide: {
    flex: 2,
  },
  section: {
    gap: 4,
  },
  summary: {
    gap: 18,
  },
});
