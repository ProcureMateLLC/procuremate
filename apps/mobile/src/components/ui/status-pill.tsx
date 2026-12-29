import { StyleSheet, Text, View } from 'react-native';

import type { StatusKind } from '../../theme/tokens';
import { useAppTheme } from '../../theme/use-app-theme';

type StatusPillProps = Readonly<{
  kind: StatusKind;
  label: string;
}>;

export function StatusPill({ kind, label }: StatusPillProps) {
  const theme = useAppTheme();
  const palette = getStatusPalette(kind, theme);

  return (
    <View
      accessibilityLabel={label}
      accessibilityRole="text"
      style={[styles.pill, { backgroundColor: palette.backgroundColor }]}
    >
      <Text
        accessibilityState={{ disabled: false }}
        style={[theme.typography.caption, { color: palette.color }]}
      >
        {label}
      </Text>
    </View>
  );
}

function getStatusPalette(kind: StatusKind, theme: ReturnType<typeof useAppTheme>) {
  const semanticForeground = (lightColor: string): string =>
    theme.colorScheme === 'dark' ? theme.colors.text : lightColor;
  switch (kind) {
    case 'critical':
      return {
        backgroundColor: theme.colors.criticalSoft,
        color: semanticForeground(theme.colors.critical),
      };
    case 'low':
      return {
        backgroundColor: theme.colors.lowSoft,
        color: semanticForeground(theme.colors.low),
      };
    case 'healthy':
      return {
        backgroundColor: theme.colors.healthySoft,
        color: semanticForeground(theme.colors.healthy),
      };
    case 'review':
      return { backgroundColor: theme.colors.reviewSoft, color: theme.colors.text };
    case 'buy':
      return {
        backgroundColor: theme.colors.buySoft,
        color: semanticForeground(theme.colors.buy),
      };
    case 'move':
      return { backgroundColor: theme.colors.aquaSoft, color: theme.colors.move };
    case 'neutral':
      return {
        backgroundColor: theme.colors.neutralSoft,
        color: semanticForeground(theme.colors.neutral),
      };
  }
}

const styles = StyleSheet.create({
  pill: {
    alignSelf: 'flex-start',
    flexShrink: 1,
    maxWidth: '100%',
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
});
