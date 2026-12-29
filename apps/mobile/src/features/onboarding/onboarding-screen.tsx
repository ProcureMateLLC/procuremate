import type { PropsWithChildren } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { useAppTheme } from '../../theme/use-app-theme';
import { ONBOARDING_STEP_ORDER } from './onboarding-steps';

/** Total steps shown on the progress bar: facility, buildings, rooms, volume, confirm, items. */
const TOTAL_STEPS = ONBOARDING_STEP_ORDER.length;

type OnboardingScreenProps = PropsWithChildren<
  Readonly<{
    description: string;
    onBack?: () => void;
    step: number;
    title: string;
  }>
>;

export function OnboardingScreen({
  children,
  description,
  onBack,
  step,
  title,
}: OnboardingScreenProps) {
  const theme = useAppTheme();

  return (
    <AppScreen>
      <ScreenHeader title="" onBack={onBack} />
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.fill}
      >
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <View style={styles.stepLabel}>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              Workspace setup
            </Text>
            <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
              Step {step} of {TOTAL_STEPS}
            </Text>
          </View>
          <View
            accessible
            accessibilityLabel={`Step ${step} of ${TOTAL_STEPS}`}
            accessibilityRole="progressbar"
            accessibilityValue={{
              min: 1,
              max: TOTAL_STEPS,
              now: step,
              text: `Step ${step} of ${TOTAL_STEPS}`,
            }}
            style={[styles.progress, { backgroundColor: theme.colors.surfaceMuted }]}
          >
            <View
              style={[
                styles.progressSegment,
                { backgroundColor: theme.colors.aqua, width: `${(step / TOTAL_STEPS) * 100}%` },
              ]}
            />
          </View>
          <View style={styles.heading}>
            <Text
              accessibilityRole="header"
              style={[theme.typography.title, { color: theme.colors.text }]}
            >
              {title}
            </Text>
            <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
              {description}
            </Text>
          </View>
          {children}
        </ScrollView>
      </KeyboardAvoidingView>
    </AppScreen>
  );
}

const styles = StyleSheet.create({
  content: {
    gap: 24,
    padding: 22,
    paddingBottom: 40,
  },
  fill: {
    flex: 1,
  },
  stepLabel: { flexDirection: 'row', justifyContent: 'space-between' },
  heading: {
    gap: 8,
  },
  progress: {
    height: 5,
    borderRadius: 999,
    overflow: 'hidden',
  },
  progressSegment: {
    borderRadius: 999,
    height: 5,
  },
});
