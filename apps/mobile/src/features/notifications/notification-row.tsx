import type { MobileNotificationAction, MobileNotificationItem } from '@procuremate/shared-types';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Icon, type IconName } from '../../components/ui/icon';
import { useAppTheme } from '../../theme/use-app-theme';
import {
  notificationAccessibilityLabel,
  notificationActionLabel,
  notificationTimeLabel,
} from './presentation';

export function NotificationRow({
  item,
  busy = false,
  disabledReason,
  onPress,
}: Readonly<{
  item: MobileNotificationItem;
  busy?: boolean;
  disabledReason?: string;
  onPress: (action: MobileNotificationAction) => void | Promise<void>;
}>) {
  const theme = useAppTheme();
  const unread = item.readAt === null;
  const category: { icon: IconName; color: string; background: string } =
    item.kind === 'low_stock'
      ? { icon: 'track', color: theme.colors.lowText, background: theme.colors.lowSoft }
      : item.kind === 'needs_review'
        ? { icon: 'scan', color: theme.colors.text, background: theme.colors.reviewSoft }
        : item.kind === 'camera_offline'
          ? {
              icon: 'cameras',
              color: theme.colors.criticalText,
              background: theme.colors.criticalSoft,
            }
          : { icon: 'requests', color: theme.colors.move, background: theme.colors.aquaSoft };
  const disabled = busy || disabledReason !== undefined;
  const actionLabel = disabledReason ?? notificationActionLabel(item.action);
  return (
    <Pressable
      accessibilityLabel={notificationAccessibilityLabel(item, actionLabel)}
      accessibilityRole="button"
      accessibilityState={{ busy, disabled }}
      disabled={disabled}
      onPress={() => onPress(item.action)}
      style={({ pressed }) => [
        styles.row,
        {
          backgroundColor: category.background,
          borderColor: category.background,
          borderRadius: theme.radii.lg,
          minHeight: theme.sizing.minimumTouchTarget,
          opacity: pressed ? 0.82 : 1,
          padding: theme.spacing.lg,
        },
      ]}
    >
      <View
        accessibilityElementsHidden
        style={[styles.categoryIcon, { backgroundColor: category.background }]}
      >
        <Icon name={category.icon} color={category.color} size={22} />
      </View>
      <View style={styles.copy}>
        <View style={styles.meta}>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {notificationTimeLabel(item.createdAt)}
          </Text>
        </View>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {item.title}
        </Text>
        {item.context === null ? null : (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {item.context}
          </Text>
        )}
        <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
          {busy ? 'Opening…' : actionLabel}
        </Text>
      </View>
      {unread ? (
        <View
          accessibilityElementsHidden
          style={[styles.unreadDot, { backgroundColor: category.color }]}
        />
      ) : null}
    </Pressable>
  );
}

export function NotificationFoldRow({
  action,
  busy = false,
  count,
  disabledReason,
  onPress,
}: Readonly<{
  action: MobileNotificationAction;
  busy?: boolean;
  count: number;
  disabledReason?: string;
  onPress: (action: MobileNotificationAction) => void | Promise<void>;
}>) {
  const theme = useAppTheme();
  const label = `${count} more ${count === 1 ? 'notification' : 'notifications'}`;
  const disabled = busy || disabledReason !== undefined;
  const actionLabel = disabledReason ?? notificationActionLabel(action);
  return (
    <Pressable
      accessibilityLabel={`${label}. ${actionLabel}.`}
      accessibilityRole="button"
      accessibilityState={{ busy, disabled }}
      disabled={disabled}
      onPress={() => onPress(action)}
      style={({ pressed }) => [
        styles.fold,
        {
          borderColor: theme.colors.border,
          minHeight: theme.sizing.minimumTouchTarget,
          opacity: pressed ? 0.82 : 1,
        },
      ]}
    >
      <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>{label}</Text>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        {busy ? 'Opening…' : actionLabel}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  copy: { flex: 1, gap: 4 },
  unreadDot: { width: 7, height: 7, borderRadius: 4, marginTop: 8 },
  categoryIcon: {
    borderRadius: 12,
    height: 40,
    width: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fold: {
    alignItems: 'center',
    borderBottomWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
  },
  meta: { flexDirection: 'row', justifyContent: 'space-between' },
  row: { alignItems: 'flex-start', borderWidth: 1, flexDirection: 'row', gap: 12 },
});
