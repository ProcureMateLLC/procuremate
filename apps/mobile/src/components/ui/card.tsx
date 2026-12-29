import type { PropsWithChildren } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { useAppTheme } from '../../theme/use-app-theme';

type CardProps = PropsWithChildren<
  Readonly<{
    accessibilityLabel?: string;
    onPress?: () => void;
    tone?: 'surface' | 'aqua' | 'navy';
  }>
>;

export function Card({ accessibilityLabel, children, onPress, tone = 'surface' }: CardProps) {
  const theme = useAppTheme();
  const cardStyle = [
    styles.card,
    {
      backgroundColor:
        tone === 'aqua'
          ? theme.colors.aquaSoft
          : tone === 'navy'
            ? theme.colors.navy
            : theme.colors.surface,
      borderColor: theme.colors.border,
      borderRadius: theme.radii.lg,
      padding: theme.spacing.lg,
    },
  ];

  if (onPress === undefined) {
    return <View style={cardStyle}>{children}</View>;
  }

  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        cardStyle,
        { minHeight: theme.sizing.minimumTouchTarget, opacity: pressed ? 0.9 : 1 },
      ]}
    >
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
  },
});
