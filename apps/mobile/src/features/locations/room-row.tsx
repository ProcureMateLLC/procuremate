import type { MobileRoom } from '@procuremate/shared-types';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Icon } from '../../components/ui/icon';
import { useAppTheme } from '../../theme/use-app-theme';
import { reservedRoomLabel, roomAttentionPresentation, roomSignalLabel } from './presentation';

type RoomRowProps = Readonly<{
  onPress: (roomId: string) => void;
  room: MobileRoom;
}>;

export function RoomRow({ onPress, room }: RoomRowProps) {
  const theme = useAppTheme();
  const attention = roomAttentionPresentation(room);
  const reservedLabel = reservedRoomLabel(room.reservedKind);
  const signal = roomSignalLabel(room.cameraLive);
  const label = [room.name, reservedLabel, attention.label, signal].filter(Boolean).join(', ');

  return (
    <Pressable
      accessibilityHint="Opens this room's current inventory"
      accessibilityLabel={label}
      accessibilityRole="button"
      onPress={() => onPress(room.id)}
      style={({ pressed }) => [
        styles.row,
        {
          borderColor: theme.colors.border,
          borderRadius: 12,
          marginVertical: 5,
          paddingHorizontal: 14,
          minHeight: theme.sizing.minimumTouchTarget,
          opacity: pressed ? 0.82 : 1,
          paddingVertical: theme.spacing.md,
        },
      ]}
    >
      <View style={styles.copy}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>{room.name}</Text>
        {reservedLabel === null ? null : (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {reservedLabel}
          </Text>
        )}
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>{signal}</Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {attention.kind === 'healthy' ? `${room.inventoryCount} tracked items` : attention.label}
        </Text>
      </View>
      <View style={styles.trailing}>
        <Icon name="chevron" size={18} color={attentionColor(attention.kind, theme)} />
      </View>
    </Pressable>
  );
}

function attentionColor(
  kind: ReturnType<typeof roomAttentionPresentation>['kind'],
  theme: ReturnType<typeof useAppTheme>,
): string {
  switch (kind) {
    case 'critical':
      return theme.colors.critical;
    case 'low':
      return theme.colors.low;
    case 'move':
      return theme.colors.move;
    case 'healthy':
      return theme.colors.healthy;
    case 'neutral':
      return theme.colors.neutral;
    case 'review':
    case 'buy':
      return theme.colors.neutral;
  }
}

const styles = StyleSheet.create({
  copy: {
    flex: 1,
    gap: 2,
  },
  row: {
    alignItems: 'center',
    borderWidth: 1,
    flexDirection: 'row',
    gap: 10,
  },
  trailing: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 8,
  },
});
