import type { MobileInventoryItem } from '@procuremate/shared-types';
import { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import { loadInventory } from '../../lib/api/inventory';
import type { MobileProductQueryScope } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';

export type ItemIdentityChoice = Readonly<{ id: string | null; name: string; unit: string }>;

/** Edits a provisional reading only. The containing review owns the eventual save. */
export function ItemIdentityPicker({
  scope,
  roomId,
  currentUnit,
  quantity,
  onPick,
  onCancel,
}: Readonly<{
  scope: MobileProductQueryScope;
  roomId: string;
  currentUnit: string;
  quantity: number | null;
  onPick: (choice: ItemIdentityChoice) => void;
  onCancel: () => void;
}>) {
  const theme = useAppTheme();
  const [term, setTerm] = useState('');
  const [settled, setSettled] = useState('');
  const [pending, setPending] = useState<ItemIdentityChoice | null>(null);
  const selectionScope = JSON.stringify([scope.userId, scope.organizationId, roomId]);
  const [selection, setSelection] = useState<{ scope: string; choice: ItemIdentityChoice } | null>(
    null,
  );
  const selected = selection?.scope === selectionScope ? selection.choice : null;
  const setSelected = (choice: ItemIdentityChoice | null) =>
    setSelection(choice ? { scope: selectionScope, choice } : null);
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([scope.userId, scope.organizationId, roomId, settled, attempt]);
  const [response, setResponse] = useState<{
    key: string;
    items: readonly MobileInventoryItem[];
    status: 'ready' | 'error';
  } | null>(null);
  const current = response?.key === key && term.trim() === settled ? response : null;
  const results = current?.items ?? [];
  const status = current?.status ?? 'loading';
  useEffect(() => {
    const timer = setTimeout(() => setSettled(term.trim()), 250);
    return () => clearTimeout(timer);
  }, [term]);
  useEffect(() => {
    const controller = new AbortController();
    void loadInventory(
      { room: roomId, q: settled || undefined, limit: 20 },
      { signal: controller.signal },
    )
      .then((page) => {
        if (!controller.signal.aborted) {
          setResponse({ key, items: page.items, status: 'ready' });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setResponse({ key, items: [], status: 'error' });
      });
    return () => controller.abort();
  }, [roomId, settled, key]);
  function pick(choice: ItemIdentityChoice) {
    if (choice.unit.toLowerCase() !== currentUnit.toLowerCase()) setPending(choice);
    else onPick(choice);
  }
  const exactMatch = results.some(
    (item) => item.displayName.trim().toLowerCase() === term.trim().toLowerCase(),
  );
  return (
    <View style={{ gap: theme.spacing.md }}>
      <Text
        accessibilityRole="header"
        style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
      >
        What is this item?
      </Text>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        Your count stays {quantity ?? 'unset'}. Changes are saved with the room.
      </Text>
      <Input
        label="Find the correct item"
        value={term}
        onChangeText={(text) => {
          setTerm(text);
          setPending(null);
          setSelected(null);
        }}
        maxLength={200}
      />
      {status === 'loading' ? (
        <Text accessibilityRole="progressbar" style={{ color: theme.colors.textMuted }}>
          Finding items…
        </Text>
      ) : null}
      {status === 'error' ? (
        <StatePanel
          title="Could not find items"
          description="Reconnect and try again. Your count is kept."
          actionLabel="Try again"
          onAction={() => {
            setAttempt((value) => value + 1);
          }}
          tone="error"
        />
      ) : null}
      {results.map((item) => (
        <Pressable
          key={item.id}
          accessibilityLabel={`${item.displayName} · ${item.unit ?? 'each'}`}
          accessibilityRole="radio"
          accessibilityState={{ checked: selected?.id === item.id }}
          onPress={() => {
            setSelected({ id: item.id, name: item.displayName, unit: item.unit ?? 'each' });
            setPending(null);
          }}
          style={{
            minHeight: theme.sizing.minimumTouchTarget,
            padding: theme.spacing.lg,
            gap: theme.spacing.xs,
            borderWidth: 1,
            borderColor: selected?.id === item.id ? theme.colors.aqua : theme.colors.border,
            borderRadius: theme.radii.md,
            backgroundColor:
              selected?.id === item.id ? theme.colors.aquaSoft : theme.colors.surface,
          }}
        >
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            {item.displayName}
          </Text>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {item.unit ?? 'each'}
          </Text>
        </Pressable>
      ))}
      {term.trim() && term.trim() === settled && status === 'ready' && !exactMatch ? (
        <Button
          label={`Use new name: ${term.trim()}`}
          variant="secondary"
          selected={selected?.id === null}
          onPress={() => {
            setSelected({ id: null, name: term.trim(), unit: currentUnit });
            setPending(null);
          }}
        />
      ) : null}
      {selected && !pending ? (
        <Button label="Use this item" onPress={() => pick(selected)} />
      ) : null}
      {pending && selected ? (
        <View style={{ gap: theme.spacing.sm }}>
          <Text
            style={[theme.typography.body, { color: theme.colors.text }]}
          >{`This item is counted in ${pending.unit}, not ${currentUnit}. Keep ${quantity ?? 'the count'} ${pending.unit}? No conversion is applied.`}</Text>
          <Button label={`Use ${pending.unit}`} onPress={() => onPick(pending)} />
          <Button
            label="Choose a different item"
            variant="quiet"
            onPress={() => setPending(null)}
          />
        </View>
      ) : null}
      <Button label="Cancel item change" variant="quiet" onPress={onCancel} />
    </View>
  );
}
