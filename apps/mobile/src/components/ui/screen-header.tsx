import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useAppTheme } from '../../theme/use-app-theme';
import { Icon } from './icon';

/** Compact native page header used by the supplied mobile screen designs. */
export function ScreenHeader({
  title,
  onBack,
  backLabel = 'Back',
  action,
}: Readonly<{
  title: string;
  onBack?: () => void;
  backLabel?: string;
  action?: ReactNode;
}>) {
  const theme = useAppTheme();
  return (
    <View
      style={[
        styles.header,
        { borderBottomColor: theme.colors.border, paddingHorizontal: theme.spacing.lg },
      ]}
    >
      <View style={styles.side}>
        {onBack ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={backLabel}
            onPress={onBack}
            style={({ pressed }) => [styles.back, { opacity: pressed ? 0.6 : 1 }]}
          >
            <View style={styles.reverse}>
              <Icon name="chevron" color={theme.colors.text} size={20} />
            </View>
          </Pressable>
        ) : null}
      </View>
      <Text
        accessibilityRole="header"
        numberOfLines={2}
        style={[theme.typography.bodyStrong, styles.title, { color: theme.colors.text }]}
      >
        {title}
      </Text>
      <View style={[styles.side, styles.right]}>{action}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  side: { minWidth: 44, flexBasis: 44, flexGrow: 1 },
  right: { alignItems: 'flex-end' },
  title: { flexGrow: 2, flexShrink: 1, textAlign: 'center' },
  back: { width: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  reverse: { transform: [{ rotate: '180deg' }] },
});
