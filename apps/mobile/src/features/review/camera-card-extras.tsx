import type {
  MobileReviewAddInput,
  MobileReviewAddOffer,
  MobileReviewUnitSwitch,
} from '@procuremate/shared-types';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { isApiProblem } from '../../lib/api/envelope';
import { parseQuantityInput } from '../../lib/forms/quantity';
import { useAppTheme } from '../../theme/use-app-theme';
import {
  addActionLabel,
  addBody,
  addChangeLabel,
  addCountQuestion,
  addNote,
  addUnitWord,
  unitSwitchQuestion,
} from './presentation';

/**
 * Adds the product the camera read to the reading's room with the count on the
 * shelf now: the web card's `AddFromReadingForm`, asking what the server's offer
 * says to ask. One tap with the camera's count when it saw the product go on the
 * shelf ("Add 2 × … to …"), only "How many are left?" after a take, and the name
 * with "How many are on the shelf now?" otherwise. The name, and a prefilled
 * count, sit behind "Change". `onAdd` resolves when the add was answered and
 * throws when it did not land; that failure is said here.
 */
export function AddToRoomPanel({
  offer,
  roomName,
  onAdd,
}: Readonly<{
  offer: MobileReviewAddOffer;
  roomName: string | null;
  onAdd: (input: MobileReviewAddInput) => Promise<void>;
}>) {
  const theme = useAppTheme();
  const [name, setName] = useState(offer.name);
  const [count, setCount] = useState(offer.shelfCount === null ? '' : String(offer.shelfCount));
  // Every field shows from the start only where nothing was prefilled.
  const [editing, setEditing] = useState(offer.ask === 'count_on_shelf');
  const [error, setError] = useState<string | null>(null);
  const draft = { name, count };
  const body = addBody(offer, draft);
  const question = addCountQuestion(offer);
  const typed = parseQuantityInput(count);

  async function submit() {
    if (body === null) return;
    setError(null);
    try {
      await onAdd(body);
    } catch (problem) {
      setError(addFailureMessage(problem));
    }
  }

  return (
    <View style={styles.panel}>
      {editing ? (
        <Input
          label="Name"
          accessibilityLabel="Name"
          maxLength={200}
          onChangeText={setName}
          value={name}
        />
      ) : null}
      {editing || offer.ask === 'count_left' ? (
        <Input
          label={question}
          accessibilityLabel={question}
          hint={`Counted in ${addUnitWord(offer, typed.ok ? typed.value : null)}`}
          keyboardType="number-pad"
          onChangeText={setCount}
          value={count}
        />
      ) : null}
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        {addNote(offer, editing)}
      </Text>
      <Button
        disabled={body === null}
        label={addActionLabel(offer, draft, roomName)}
        loadingLabel="Adding"
        onPress={submit}
        variant={offer.primary ? 'primary' : 'secondary'}
      />
      {editing ? null : (
        <Button label={addChangeLabel(offer)} onPress={() => setEditing(true)} variant="quiet" />
      )}
      {error === null ? null : (
        <Text
          accessibilityRole="alert"
          style={[theme.typography.body, { color: theme.colors.critical }]}
        >
          {error}
        </Text>
      )}
    </View>
  );
}

/**
 * The camera chose a room item but counted another unit (the web card's
 * `UnitAdviceNote`). One at a time: "Is one Soap one bottle?", where yes counts
 * the item in bottles from now on and changes no count. Cases or packs: which
 * unit to answer in, and nothing to switch.
 */
export function UnitSwitchNote({
  disabled,
  onCountInPackage,
  onOpenItem,
  unitSwitch,
}: Readonly<{
  disabled: boolean;
  /** Absent where the phone may not edit items: the question is still read. */
  onCountInPackage?: () => Promise<void>;
  onOpenItem?: () => void;
  unitSwitch: MobileReviewUnitSwitch;
}>) {
  const theme = useAppTheme();
  return (
    <View style={styles.panel}>
      <Text style={[theme.typography.body, { color: theme.colors.text }]}>
        {unitSwitchQuestion(unitSwitch)}
      </Text>
      {unitSwitch.kind === 'count_in_package' ? (
        <>
          {onCountInPackage ? (
            <Button
              disabled={disabled}
              label={`Yes, count in ${unitSwitch.packageMany}`}
              loadingLabel="Saving"
              onPress={onCountInPackage}
              variant="secondary"
            />
          ) : null}
          {onOpenItem ? (
            <Button
              disabled={disabled}
              label={`No, open ${unitSwitch.itemName}`}
              onPress={onOpenItem}
              variant="quiet"
            />
          ) : null}
          {onCountInPackage ? (
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {`No count changes. Next time the camera can suggest ${unitSwitch.itemName} in one tap.`}
            </Text>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

function addFailureMessage(problem: unknown): string {
  if (isApiProblem(problem)) {
    if (problem.kind === 'offline') return "You're offline. Connect to the internet to add this.";
    if (problem.kind === 'forbidden') return "You can't add items here. Ask an administrator.";
    // The server already said what to do next ("… is already on the list",
    // "That room was removed…"); relay it rather than a "try again".
    if (problem.kind === 'conflict' || problem.kind === 'validation') return problem.message;
    if (problem.kind === 'not_found') return 'This camera change is no longer waiting.';
  }
  return 'Could not add it. Nothing was changed.';
}

const styles = StyleSheet.create({
  panel: { gap: 8 },
});
