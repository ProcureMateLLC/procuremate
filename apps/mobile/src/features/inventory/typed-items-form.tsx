import type { MobileItemCreateLine } from '@procuremate/shared-types';
import { useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { useAppTheme } from '../../theme/use-app-theme';

type TypedLine = Readonly<{ id: string; name: string; quantity: string }>;

const emptyLine = (id: string): TypedLine => ({ id, name: '', quantity: '' });

function mintRequestKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `typed-items-${globalThis.crypto.randomUUID()}`;
  }
  return `typed-items-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * The server accepted the save but matched none of the names to a product, so
 * nothing was stocked. Thrown by a `submit` that reads such a receipt. This is
 * NOT a transport failure: the request key was spent on a zero-effect receipt,
 * so the form rotates it before the corrected attempt.
 */
export class TypedItemsUnmatchedError extends Error {
  readonly names: readonly string[];

  constructor(names: readonly string[]) {
    super(unmatchedCopy(names));
    this.name = 'TypedItemsUnmatchedError';
    this.names = names;
  }
}

function unmatchedCopy(names: readonly string[]): string {
  const [first, ...rest] = names;
  if (first === undefined) {
    return "Those names didn't match a product. Try the names as they appear on the shelf.";
  }
  const subject = rest.length === 0 ? first : `${first} and ${rest.length} more`;
  return `${subject} didn't match a product. Try the name as it appears on the shelf.`;
}

/**
 * The typed "what's here and how many" line editor, shared by onboarding item
 * capture and the room add-items panel so there is exactly one way to type
 * stock in. It owns its rows, submission state, AND the replay key: the key is
 * minted once per logical save and rotated ONLY after a success, so a retry
 * after a lost response replays the server's ledger receipt instead of
 * counting the shelf twice. (If the failed attempt actually landed, a retried
 * save with edited lines settles on the ORIGINAL receipt — the at-most-once
 * semantics every handheld write carries.) The caller owns what saving means:
 * `submit` resolving clears the rows, throwing shows the retry copy. Lines
 * without a name or a positive whole count are dropped rather than blocking
 * the save.
 */
export function TypedItemsForm({
  submit,
  initialName = '',
  onSubmittingChange,
}: Readonly<{
  submit: (lines: readonly MobileItemCreateLine[], requestKey: string) => Promise<void>;
  initialName?: string;
  onSubmittingChange?: (submitting: boolean) => void;
}>) {
  const theme = useAppTheme();
  const [lines, setLines] = useState<readonly TypedLine[]>([
    { ...emptyLine('0'), name: initialName },
  ]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestKey = useRef(mintRequestKey());
  const inFlight = useRef(false);
  const named = lines.filter((line) => line.name.trim() !== '').length;
  const valid = lines
    .map((line) => ({ display_name: line.name.trim(), quantity: Number(line.quantity) }))
    .filter(
      (line) =>
        line.display_name !== '' &&
        Number.isInteger(line.quantity) &&
        line.quantity > 0 &&
        line.quantity <= 2_147_483_647,
    );

  async function save() {
    if (inFlight.current) return;
    if (valid.length === 0) return;

    inFlight.current = true;
    setSubmitting(true);
    onSubmittingChange?.(true);
    setError(null);
    try {
      await submit(valid, requestKey.current);
      // Only now is this logical save spent — the NEXT save is a different add.
      requestKey.current = mintRequestKey();
      setLines([emptyLine('0')]);
    } catch (caught) {
      if (caught instanceof TypedItemsUnmatchedError) {
        // The server completed this key with nothing saved; a replay would
        // return the same empty receipt. The corrected attempt is a new save.
        requestKey.current = mintRequestKey();
        setError(caught.message);
      } else {
        setError('Could not save those items. Try again.');
      }
    } finally {
      inFlight.current = false;
      setSubmitting(false);
      onSubmittingChange?.(false);
    }
  }

  return (
    <View style={styles.form}>
      {lines.map((line, index) => (
        <View key={line.id} style={styles.row}>
          <View style={styles.name}>
            <Input
              accessibilityLabel={`Item ${index + 1} name`}
              editable={!submitting}
              label="Item"
              onChangeText={(name) =>
                setLines((rows) => rows.map((row) => (row.id === line.id ? { ...row, name } : row)))
              }
              placeholder="e.g. Canned soup"
              value={line.name}
            />
          </View>
          <View style={styles.quantity}>
            <Input
              accessibilityLabel={`Item ${index + 1} quantity`}
              editable={!submitting}
              keyboardType="number-pad"
              label="Qty"
              onChangeText={(quantity) =>
                setLines((rows) =>
                  rows.map((row) => (row.id === line.id ? { ...row, quantity } : row)),
                )
              }
              placeholder="0"
              value={line.quantity}
            />
          </View>
        </View>
      ))}
      <Button
        label="+ Add another item"
        disabled={submitting}
        onPress={() => setLines((rows) => [...rows, emptyLine(`${rows.length}-${Date.now()}`)])}
        variant="secondary"
      />
      {error !== null ? (
        <Text
          accessibilityRole="alert"
          style={[theme.typography.body, { color: theme.colors.critical }]}
        >
          {error}
        </Text>
      ) : null}
      <Button
        label={`Save ${named} item${named === 1 ? '' : 's'}`}
        disabled={valid.length === 0}
        loading={submitting}
        loadingLabel="Saving items"
        onPress={() => void save()}
        variant="primary"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  form: {
    gap: 10,
  },
  name: {
    flex: 2,
  },
  quantity: {
    flex: 1,
  },
  row: {
    flexDirection: 'row',
    gap: 8,
  },
});
