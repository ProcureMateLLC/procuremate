import type { MobileTodayCard } from '@procuremate/shared-types';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Icon } from '../../components/ui/icon';
import { StatusPill } from '../../components/ui/status-pill';
import type { StatusKind } from '../../theme/tokens';
import { useAppTheme } from '../../theme/use-app-theme';

type ActionCardProps = Readonly<{
  card: MobileTodayCard;
  onPress: () => void;
}>;

export function ActionCard({ card, onPress }: ActionCardProps) {
  const theme = useAppTheme();
  const label = `${card.title}. ${card.detail}`;

  return (
    <Pressable
      accessibilityHint="Opens the recommended next step"
      accessibilityLabel={label}
      accessibilityRole="button"
      onPress={onPress}
      testID="home-action-card"
      style={({ pressed }) => [
        styles.card,
        {
          backgroundColor: theme.colors.surfaceMuted,
          borderColor: theme.colors.border,
          borderRadius: theme.radii.lg,
          minHeight: theme.sizing.minimumTouchTarget,
          opacity: pressed ? 0.84 : 1,
          padding: theme.spacing.md,
        },
      ]}
    >
      <View style={styles.countColumn}>
        <Text style={[styles.count, theme.typography.title, { color: toneColor(card, theme) }]}>
          {card.count}
        </Text>
      </View>
      <View style={styles.copy}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {card.title}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {card.detail}
        </Text>
        <StatusPill kind={statusKind(card)} label={statusLabel(card.kind)} />
      </View>
      <Icon name="chevron" size={18} color={theme.colors.textMuted} />
    </Pressable>
  );
}

function statusKind(card: MobileTodayCard): StatusKind {
  switch (card.kind) {
    case 'review':
      return 'review';
    case 'move':
      return 'move';
    case 'request':
    case 'receiving':
    case 'recount':
      return 'neutral';
    case 'buy':
      return 'buy';
  }
}

function statusLabel(kind: MobileTodayCard['kind']): string {
  switch (kind) {
    case 'review':
      return 'Review';
    case 'move':
      return 'Move';
    case 'request':
      return 'Request';
    case 'receiving':
      return 'Receiving';
    case 'buy':
      return 'Buy';
    case 'recount':
      return 'Count';
  }
}

function toneColor(card: MobileTodayCard, theme: ReturnType<typeof useAppTheme>): string {
  switch (card.tone) {
    case 'err':
      return theme.colors.criticalText;
    case 'warn':
      return theme.colors.lowText;
    case 'violet':
      return theme.colors.move;
    case 'neutral':
      return theme.colors.text;
  }
}

const styles = StyleSheet.create({
  card: {
    alignItems: 'center',
    borderWidth: 1,
    flexDirection: 'row',
    gap: 14,
  },
  copy: {
    flex: 1,
    gap: 3,
  },
  count: {
    fontVariant: ['tabular-nums'],
  },
  countColumn: {
    maxWidth: '28%',
    minWidth: 48,
    alignItems: 'flex-start',
    gap: 6,
  },
});
