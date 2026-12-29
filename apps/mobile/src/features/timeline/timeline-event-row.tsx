import type { MobileTimelineEvent } from '@procuremate/shared-types';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useAppTheme } from '../../theme/use-app-theme';
import { Icon } from '../../components/ui/icon';
import { eventDisplayLabel, sourceLabel, formatDelta, formatNumber } from './presentation';

export function TimelineEventRow({
  event,
  onPress,
  showDate = false,
}: Readonly<{ event: MobileTimelineEvent; onPress?: () => void; showDate?: boolean }>) {
  const theme = useAppTheme();
  const attribution = event.who ?? 'Person not recorded';
  const location =
    event.event === 'moved'
      ? `${event.fromRoom ?? 'Unknown room'} to ${event.toRoom ?? 'Unknown room'}`
      : (event.room ?? 'Room not recorded');
  const quantity =
    event.event === 'rearranged'
      ? 'Count unchanged'
      : event.event === 'moved'
        ? `${formatNumber(event.quantity)} units`
        : formatDelta(event.delta, event.quantity);
  const eventKind = eventDisplayLabel(event.event);
  const label =
    event.event === 'moved'
      ? `Moved ${event.item}, ${formatNumber(event.quantity)} units, from ${event.fromRoom ?? 'unknown room'} to ${event.toRoom ?? 'unknown room'}, ${attribution.toLowerCase()}`
      : `${eventKind}${event.event === 'waste' || event.event === 'sample' ? ' for' : ''} ${event.item}, ${quantity}, ${location}, ${attribution}`;

  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole={onPress ? 'button' : 'summary'}
      accessibilityHint={onPress ? 'Open event details' : undefined}
      disabled={!onPress}
      onPress={onPress}
      style={({ pressed }) => [styles.row, { opacity: pressed ? 0.7 : 1 }]}
    >
      <View style={styles.markerColumn}>
        <View style={[styles.marker, { backgroundColor: theme.colors.surfaceMuted }]}>
          <Icon
            name={
              event.event === 'moved'
                ? 'move'
                : event.source === 'camera'
                  ? 'cameras'
                  : event.source === 'delivery'
                    ? 'receiving'
                    : 'track'
            }
            color={event.event === 'moved' ? theme.colors.move : theme.colors.text}
            size={18}
          />
        </View>
        <View style={[styles.rule, { backgroundColor: theme.colors.border }]} />
      </View>
      <View style={[styles.content, { paddingBottom: theme.spacing.xl }]}>
        <View style={styles.topLine}>
          <View style={styles.eventHeading}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {event.item}
            </Text>
          </View>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {formatWhen(event.when, showDate)}
          </Text>
        </View>
        <View style={styles.detailLine}>
          <Text style={[theme.typography.bodyStrong, { color: quantityColor(event, theme) }]}>
            {quantity}
          </Text>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {eventKind}
          </Text>
        </View>
        <View>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {location}
          </Text>
        </View>
        <View style={styles.detailLine}>
          <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
            {sourceLabel(event.source)}
          </Text>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {attribution}
          </Text>
        </View>
        {event.count > 1 ? (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {event.count} changes · View history
          </Text>
        ) : null}
        {event.detail?.before !== null &&
        event.detail?.before !== undefined &&
        event.detail.after !== null ? (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {formatNumber(event.detail.before)} → {formatNumber(event.detail.after)}{' '}
            {event.detail.unit ?? 'units'}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

function formatWhen(value: string, showDate: boolean): string {
  return new Intl.DateTimeFormat('en-US', {
    ...(showDate ? { month: 'short' as const, day: 'numeric' as const } : {}),
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(value));
}

function toneColor(event: MobileTimelineEvent, theme: ReturnType<typeof useAppTheme>): string {
  if (event.event === 'moved') return theme.colors.move;
  if ((event.delta ?? 0) < 0) return theme.colors.low;
  return theme.colors.healthy;
}

function quantityColor(event: MobileTimelineEvent, theme: ReturnType<typeof useAppTheme>): string {
  return theme.colorScheme === 'dark' ? theme.colors.text : toneColor(event, theme);
}

const styles = StyleSheet.create({
  content: { flex: 1, gap: 7 },
  detailLine: { alignItems: 'center', flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  eventHeading: { flex: 1, gap: 2 },
  marker: {
    borderRadius: 10,
    height: 32,
    width: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  markerColumn: { alignItems: 'center', width: 32 },
  row: { flexDirection: 'row', gap: 12, minHeight: 44 },
  rule: { flex: 1, marginTop: 4, width: 1 },
  topLine: {
    alignItems: 'baseline',
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'space-between',
  },
});
