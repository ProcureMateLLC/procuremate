import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { useAppTheme } from '../../theme/use-app-theme';
import { OnboardingScreen } from './onboarding-screen';
import type { FacilityTypeOption, OnboardingBuilding, OnboardingDraft } from './schema';
import {
  buildingsMissingRooms,
  canContinueRooms,
  normalizeLocationName,
  reduceOnboardingDraft,
} from './state';

type RoomsScreenProps = Readonly<{
  draft: OnboardingDraft;
  facilityType: FacilityTypeOption;
  onBack: () => void;
  onContinue: () => void;
  onDraftChange: (draft: OnboardingDraft) => void;
}>;

/**
 * Location Spec v1 §3 rebuild, mirrored onto the handheld — step 3 of 6.
 * Repeats the room-chip picker once per building (mirrors web's `StepRooms`),
 * keyed by the building's current name (Task 16's `TOGGLE_ROOM`/`ADD_ROOM`
 * take the building name, not an id — simpler than web's id-keying since the
 * handheld's buildings step never needs to survive a rename mid-toggle).
 *
 * File kept as `locations-screen.tsx` (Task 17 modifies it in place); the
 * export is renamed to `RoomsScreen` because "locations" already means
 * buildings elsewhere in this codebase (`locations` table = buildings) and
 * reusing that word for a room picker would collide with that meaning.
 */
export function RoomsScreen({
  draft,
  facilityType,
  onBack,
  onContinue,
  onDraftChange,
}: RoomsScreenProps) {
  const missing = buildingsMissingRooms(draft.buildings);
  const canContinue = canContinueRooms(draft.buildings);
  const theme = useAppTheme();
  const roomCount = draft.buildings.reduce((total, building) => total + building.rooms.length, 0);

  return (
    <OnboardingScreen
      onBack={onBack}
      description="Add each room where you store supplies. Choose a suggestion or give the next room its own name."
      step={3}
      title="Add your rooms"
    >
      <Text
        accessibilityLiveRegion="polite"
        style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
      >
        {roomCount} {roomCount === 1 ? 'room' : 'rooms'} added
      </Text>
      <View style={styles.buildings}>
        {draft.buildings.map((building) => (
          <BuildingRooms
            building={building}
            key={building.name}
            hasError={missing.some((entry) => entry.name === building.name)}
            onDraftChange={onDraftChange}
            draft={draft}
            suggestions={facilityType.locationSuggestions}
          />
        ))}
      </View>

      <View style={styles.actions}>
        <View style={styles.action}>
          <Button disabled={!canContinue} label="Continue" onPress={onContinue} />
        </View>
      </View>
    </OnboardingScreen>
  );
}

function BuildingRooms({
  building,
  draft,
  hasError,
  onDraftChange,
  suggestions,
}: Readonly<{
  building: OnboardingBuilding;
  draft: OnboardingDraft;
  hasError: boolean;
  onDraftChange: (draft: OnboardingDraft) => void;
  suggestions: readonly string[];
}>) {
  const theme = useAppTheme();
  const [customName, setCustomName] = useState('');
  const choices = uniqueNames(suggestions).filter((name) => !includesName(building.rooms, name));
  const normalizedCustomName = normalizeLocationName(customName);
  const atRoomLimit = building.rooms.length >= 50;
  const customError =
    normalizedCustomName.length > 120
      ? 'Use 120 characters or fewer.'
      : normalizedCustomName !== '' && includesName(building.rooms, normalizedCustomName)
        ? 'This room is already added. Give the next room its own name.'
        : normalizedCustomName !== '' && atRoomLimit
          ? 'You can add up to 50 rooms.'
          : undefined;

  const addCustom = () => {
    if (normalizedCustomName === '' || customError !== undefined) return;
    onDraftChange(
      reduceOnboardingDraft(draft, {
        type: 'ADD_ROOM',
        building: building.name,
        name: customName,
      }),
    );
    setCustomName('');
  };

  return (
    <Card>
      <View style={styles.buildingHeading}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {building.name.trim() === '' ? 'Untitled building' : building.name}
        </Text>
      </View>

      <View style={styles.list}>
        {choices.map((name) => (
          <Button
            label={`Add ${name}`}
            variant="secondary"
            disabled={atRoomLimit}
            key={name.toLocaleLowerCase()}
            onPress={() =>
              onDraftChange(
                reduceOnboardingDraft(draft, {
                  type: 'ADD_ROOM',
                  building: building.name,
                  name,
                }),
              )
            }
          />
        ))}
      </View>

      {building.rooms.map((name) => (
        <View key={name} style={styles.roomRow}>
          <Text
            style={[theme.typography.bodyStrong, styles.customInput, { color: theme.colors.text }]}
          >
            {name}
          </Text>
          <Button
            label="Remove"
            accessibilityLabel={`Remove ${name} from ${building.name}`}
            onPress={() =>
              onDraftChange(
                reduceOnboardingDraft(draft, {
                  type: 'TOGGLE_ROOM',
                  building: building.name,
                  name,
                }),
              )
            }
            variant="quiet"
          />
        </View>
      ))}

      <View style={styles.customRow}>
        <View style={styles.customInput}>
          <Input
            accessibilityLabel={`Add a room to ${building.name}`}
            error={customError}
            label="Custom room"
            onChangeText={setCustomName}
            placeholder="e.g. Basement pantry"
            value={customName}
          />
        </View>
        <Button
          disabled={normalizedCustomName === '' || customError !== undefined}
          label="Add another room"
          onPress={addCustom}
          variant="secondary"
        />
      </View>

      {hasError ? (
        <Text
          accessibilityRole="alert"
          style={[theme.typography.body, { color: theme.colors.critical }]}
        >
          {building.name.trim() === '' ? 'This building' : building.name} needs at least one room.
        </Text>
      ) : null}
    </Card>
  );
}

function uniqueNames(names: readonly string[]): string[] {
  const result: string[] = [];
  for (const name of names) {
    if (!includesName(result, name)) result.push(name);
  }
  return result;
}

function includesName(names: readonly string[], name: string): boolean {
  const key = normalizeLocationName(name).toLocaleLowerCase();
  return names.some((candidate) => normalizeLocationName(candidate).toLocaleLowerCase() === key);
}

const styles = StyleSheet.create({
  action: {
    flex: 1,
  },
  actions: {
    flexDirection: 'row',
    gap: 12,
  },
  buildingHeading: {
    marginBottom: 4,
  },
  buildings: {
    gap: 16,
  },
  customInput: {
    flex: 1,
  },
  customRow: {
    gap: 12,
  },
  list: {
    gap: 10,
  },
  roomRow: { alignItems: 'center', flexDirection: 'row', gap: 8 },
});
