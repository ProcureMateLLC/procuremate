import type { MobileBuilding } from '@procuremate/shared-types';
import { StyleSheet, Text, View } from 'react-native';

import { StatusPill } from '../../components/ui/status-pill';
import { useAppTheme } from '../../theme/use-app-theme';
import { roomAttentionPresentation } from './presentation';
import { RoomRow } from './room-row';

type BuildingSectionProps = Readonly<{
  building: MobileBuilding;
  onRoomPress: (roomId: string) => void;
}>;

export function BuildingSection({ building, onRoomPress }: BuildingSectionProps) {
  const theme = useAppTheme();
  const attention = roomAttentionPresentation(building);
  const roomCount = building.rooms.length;

  return (
    <View accessibilityLabel={building.name}>
      <View style={styles.heading}>
        <View style={styles.copy}>
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            {building.name}
          </Text>
          {building.address === null ? null : (
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {building.address}
            </Text>
          )}
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {`${roomCount} ${roomCount === 1 ? 'room' : 'rooms'} · ${building.inventoryCount} tracked ${building.inventoryCount === 1 ? 'item' : 'items'}`}
          </Text>
        </View>
        {attention.kind === 'neutral' || attention.kind === 'healthy' ? null : (
          <StatusPill kind={attention.kind} label={attention.label} />
        )}
      </View>
      {roomCount === 0 ? (
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          No rooms yet
        </Text>
      ) : (
        <View>
          {building.rooms.map((room) => (
            <RoomRow key={room.id} onPress={onRoomPress} room={room} />
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  copy: {
    flex: 1,
    gap: 2,
  },
  heading: {
    paddingBottom: 12,
    flexWrap: 'wrap',
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: 12,
  },
});
