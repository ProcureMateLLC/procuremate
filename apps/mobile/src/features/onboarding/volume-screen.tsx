import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { useAppTheme } from '../../theme/use-app-theme';
import { OnboardingScreen } from './onboarding-screen';
import { VOLUME_PERIODS, type OnboardingDraft, type VolumePeriod } from './schema';
import { canFinishVolume, reduceOnboardingDraft } from './state';

type VolumeScreenProps = Readonly<{
  draft: OnboardingDraft;
  onBack: () => void;
  onContinue: () => void;
  onDraftChange: (draft: OnboardingDraft) => void;
}>;

function periodLabel(period: VolumePeriod): string {
  return period === 'standing' ? 'Standing count' : `Per ${period}`;
}

/**
 * Location Spec v1 §3 rebuild, mirrored onto the handheld — step 4 of 6.
 * One number is all the par engine needs to suggest starting target levels;
 * this step is always skippable (mirrors web's `StepVolume`), and its answer
 * rides along in the same confirm POST that creates the org (Task 7's
 * confirm route already accepts an optional `dailyVolume`).
 */
export function VolumeScreen({ draft, onBack, onContinue, onDraftChange }: VolumeScreenProps) {
  const theme = useAppTheme();
  const { volume } = draft;
  const canFinish = canFinishVolume(volume);

  return (
    <OnboardingScreen
      onBack={onBack}
      description="One number is all we need to suggest a target level for everything you stock. This is optional — skip it if you'd rather set targets later."
      step={4}
      title="How often do you use supplies?"
    >
      <Input
        keyboardType="decimal-pad"
        label="How many people do you serve?"
        onChangeText={(value) =>
          onDraftChange(reduceOnboardingDraft(draft, { type: 'SET_VOLUME', volume: { value } }))
        }
        placeholder="e.g. 90"
        value={volume.value}
      />

      <Input
        autoCapitalize="none"
        label="What do you serve?"
        maxLength={40}
        onChangeText={(noun) =>
          onDraftChange(reduceOnboardingDraft(draft, { type: 'SET_VOLUME', volume: { noun } }))
        }
        placeholder="residents, patients, meals…"
        value={volume.noun}
      />

      <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>Frequency</Text>
      <View accessibilityLabel="Frequency" accessibilityRole="radiogroup" style={styles.periods}>
        {VOLUME_PERIODS.map((period) => {
          const checked = period === volume.period;
          return (
            <Pressable
              accessibilityLabel={periodLabel(period)}
              accessibilityRole="radio"
              accessibilityState={{ checked }}
              key={period}
              onPress={() =>
                onDraftChange(
                  reduceOnboardingDraft(draft, { type: 'SET_VOLUME', volume: { period } }),
                )
              }
              style={({ pressed }) => [
                styles.period,
                {
                  backgroundColor: checked ? theme.colors.aquaSoft : theme.colors.surface,
                  borderColor: checked ? theme.colors.aqua : theme.colors.border,
                  opacity: pressed ? 0.82 : 1,
                },
              ]}
            >
              <Text style={[theme.typography.body, { color: theme.colors.text }]}>
                {periodLabel(period)}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View style={styles.actions}>
        <View style={styles.action}>
          <Button label="Skip" onPress={onContinue} variant="quiet" />
        </View>
        <View style={styles.action}>
          <Button disabled={!canFinish} label="Continue" onPress={onContinue} />
        </View>
      </View>
    </OnboardingScreen>
  );
}

const styles = StyleSheet.create({
  action: {
    flex: 1,
  },
  actions: {
    flexDirection: 'row',
    gap: 8,
  },
  period: {
    minHeight: 44,
    justifyContent: 'center',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  periods: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
});
