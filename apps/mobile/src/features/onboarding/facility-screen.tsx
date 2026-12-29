import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { useAppTheme } from '../../theme/use-app-theme';
import { OnboardingScreen } from './onboarding-screen';
import type { FacilityTypeOption, OnboardingDraft } from './schema';
import { canContinueFacility, reduceOnboardingDraft } from './state';

type FacilityScreenProps = Readonly<{
  draft: OnboardingDraft;
  facilityTypes: readonly FacilityTypeOption[];
  onContinue: () => void;
  onDraftChange: (draft: OnboardingDraft) => void;
}>;

/**
 * Location Spec v1 §3 rebuild, mirrored onto the handheld — step 1 of 6.
 * The typical-activity question moved to the dedicated `VolumeScreen` (its own
 * step, asked after rooms are set up); this screen only collects identity.
 */
export function FacilityScreen({
  draft,
  facilityTypes,
  onContinue,
  onDraftChange,
}: FacilityScreenProps) {
  const theme = useAppTheme();
  const [expanded, setExpanded] = useState(false);
  const selectedType = facilityTypes.find((option) => option.id === draft.facilityTypeId);

  return (
    <OnboardingScreen
      description="Choose the closest match. We use it to suggest a simple starting layout."
      step={1}
      title="Tell us about your workspace"
    >
      <Input
        autoCapitalize="words"
        autoComplete="organization"
        label="Workspace name"
        onChangeText={(name) =>
          onDraftChange(reduceOnboardingDraft(draft, { type: 'SET_FACILITY_NAME', name }))
        }
        placeholder="e.g. Maple Grove Care Center"
        value={draft.facilityName}
      />
      <View>
        <View style={styles.group}>
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            Facility type
          </Text>
          <Pressable
            accessibilityLabel="Facility type"
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={() => setExpanded((current) => !current)}
            style={[styles.choice, { borderColor: theme.colors.border }]}
          >
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {selectedType?.label ?? 'Choose a facility type'}
            </Text>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {expanded ? 'Close choices' : 'Show choices'}
            </Text>
          </Pressable>
          {expanded ? (
            <View accessibilityRole="radiogroup" style={styles.group}>
              {facilityTypes.map((option) => {
                const checked = option.id === draft.facilityTypeId;
                return (
                  <Pressable
                    accessibilityLabel={option.label}
                    accessibilityRole="radio"
                    accessibilityState={{ checked }}
                    key={option.id}
                    onPress={() => {
                      onDraftChange(
                        reduceOnboardingDraft(draft, {
                          type: 'SET_FACILITY_TYPE',
                          facilityTypeId: option.id,
                        }),
                      );
                      setExpanded(false);
                    }}
                    style={({ pressed }) => [
                      styles.choice,
                      {
                        backgroundColor: checked ? theme.colors.aquaSoft : theme.colors.surface,
                        borderColor: checked ? theme.colors.aqua : theme.colors.border,
                        opacity: pressed ? 0.82 : 1,
                      },
                    ]}
                  >
                    <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                      {option.label}
                    </Text>
                    <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                      {checked ? 'Selected' : 'Select'}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
      </View>

      <Button disabled={!canContinueFacility(draft)} label="Continue" onPress={onContinue} />
    </OnboardingScreen>
  );
}

const styles = StyleSheet.create({
  choice: {
    borderRadius: 12,
    borderWidth: 1,
    gap: 3,
    minHeight: 52,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  group: {
    gap: 10,
  },
});
