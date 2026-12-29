import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { useAppTheme } from '../../theme/use-app-theme';
import { OnboardingScreen } from './onboarding-screen';
import type { OnboardingBuilding, OnboardingDraft } from './schema';
import { buildingsProblem, canContinueBuildings, reduceOnboardingDraft } from './state';

type BuildingsScreenProps = Readonly<{
  draft: OnboardingDraft;
  onBack: () => void;
  onContinue: () => void;
  onDraftChange: (draft: OnboardingDraft) => void;
}>;

/**
 * Location Spec v1 §3 rebuild, mirrored onto the handheld — step 2 of 6.
 * Mirrors the web `StepBuildings` behavior (blank and case-insensitive
 * duplicate names both block Continue, with a visible reason) using the
 * handheld's own Input/Button/Card vocabulary rather than web markup.
 */
export function BuildingsScreen({
  draft,
  onBack,
  onContinue,
  onDraftChange,
}: BuildingsScreenProps) {
  const theme = useAppTheme();
  const buildings = draft.buildings;
  const problem = buildingsProblem(buildings);
  const canContinue = canContinueBuildings(buildings);

  function setBuildings(next: readonly OnboardingBuilding[]) {
    onDraftChange(reduceOnboardingDraft(draft, { type: 'SET_BUILDINGS', buildings: next }));
  }

  function renameAt(index: number, name: string) {
    setBuildings(buildings.map((building, i) => (i === index ? { ...building, name } : building)));
  }

  function removeAt(index: number) {
    setBuildings(buildings.filter((_, i) => i !== index));
  }

  function addBuilding() {
    setBuildings([...buildings, { name: '', rooms: [] }]);
  }

  return (
    <OnboardingScreen
      onBack={onBack}
      description="Name each building you want to monitor. Most facilities have one — you can always add more later."
      step={2}
      title="Add your buildings"
    >
      <View style={styles.list}>
        {buildings.map((building, index) => (
          <View key={index} style={styles.row}>
            <View style={styles.rowInput}>
              <Input
                accessibilityLabel={`Building ${index + 1} name`}
                label={`Building ${index + 1}`}
                onChangeText={(name) => renameAt(index, name)}
                placeholder="e.g. Main building"
                value={building.name}
              />
            </View>
            {buildings.length > 1 ? (
              <Button
                accessibilityHint={`Remove building ${index + 1}`}
                label="Remove"
                onPress={() => removeAt(index)}
                variant="quiet"
              />
            ) : null}
          </View>
        ))}
      </View>

      <Button label="+ Add building" onPress={addBuilding} variant="secondary" />

      {problem !== null ? (
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole="alert"
          style={[theme.typography.body, { color: theme.colors.critical }]}
        >
          {problem === 'duplicate'
            ? 'Two buildings already have that name — give each one a different name.'
            : 'Give every building a name before continuing.'}
        </Text>
      ) : null}

      <View style={styles.actions}>
        <View style={styles.action}>
          <Button disabled={!canContinue} label="Continue" onPress={onContinue} />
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
    gap: 12,
  },
  list: {
    gap: 10,
  },
  row: {
    alignItems: 'flex-end',
    flexDirection: 'row',
    gap: 8,
  },
  rowInput: {
    flex: 1,
  },
});
