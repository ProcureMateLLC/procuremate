import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { StatePanel } from '../../components/ui/state-panel';
import { useAppTheme } from '../../theme/use-app-theme';
import type { ScanRoomOption } from './presentation';

/**
 * What the room is being picked FOR. The list of rooms is the same either way;
 * only the copy differs, so that a person adding an invoice product is never
 * told a capture cannot be filed.
 */
export type RoomPickerPurpose = 'scan' | 'add';

const COPY: Record<
  RoomPickerPurpose,
  { errorDescription: string; emptyDescription: string; emptyTitle: string }
> = {
  scan: {
    errorDescription: 'Rooms could not be loaded, so a capture cannot be filed yet.',
    emptyDescription:
      'No room in this workspace can hold a capture yet. Ask an administrator to add one.',
    emptyTitle: 'No room to scan into',
  },
  add: {
    errorDescription: 'Rooms could not be loaded, so the product cannot be added yet.',
    emptyDescription:
      'No room in this workspace can hold a product yet. Ask an administrator to add one.',
    emptyTitle: 'No room to add into',
  },
};

export function RoomPicker({
  error,
  onRetry,
  onSelect,
  purpose = 'scan',
  showBuilding = false,
  rooms,
  selectedId,
}: Readonly<{
  error: boolean;
  onRetry: () => void;
  onSelect: (id: string) => void;
  purpose?: RoomPickerPurpose;
  showBuilding?: boolean;
  rooms: readonly ScanRoomOption[];
  selectedId: string | null;
}>) {
  const theme = useAppTheme();
  const copy = COPY[purpose];

  if (error) {
    return (
      <StatePanel
        actionLabel="Try again"
        description={copy.errorDescription}
        onAction={onRetry}
        title="Rooms are unavailable"
        tone="error"
      />
    );
  }

  if (rooms.length === 0) {
    return <StatePanel description={copy.emptyDescription} title={copy.emptyTitle} />;
  }

  return (
    <Card>
      <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
        Room {selectedId === null ? '(required)' : ''}
      </Text>
      <View style={styles.rooms}>
        {rooms.map((room) => (
          <Button
            key={room.id}
            accessibilityHint={`In ${room.buildingName}`}
            label={showBuilding ? `${room.buildingName} · ${room.name}` : room.name}
            selected={selectedId === room.id}
            onPress={() => onSelect(room.id)}
            variant={selectedId === room.id ? 'primary' : 'secondary'}
          />
        ))}
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  rooms: {
    marginTop: 12,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
});
