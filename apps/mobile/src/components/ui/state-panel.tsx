import { StyleSheet, Text, View } from 'react-native';

import { useAppTheme } from '../../theme/use-app-theme';
import { Button } from './button';

type StatePanelTone = 'empty' | 'error' | 'offline' | 'success';

type StatePanelProps = Readonly<{
  actionLabel?: string;
  announce?: boolean;
  description: string;
  onAction?: () => void;
  title: string;
  tone?: StatePanelTone;
}>;

export function StatePanel({
  actionLabel,
  announce = false,
  description,
  onAction,
  title,
  tone = 'empty',
}: StatePanelProps) {
  const theme = useAppTheme();
  const color = getToneColor(tone, theme);
  const shouldShowAction = actionLabel !== undefined && onAction !== undefined;

  return (
    <View style={[styles.panel, { backgroundColor: theme.colors.surface, borderColor: color }]}>
      <View
        accessibilityLiveRegion={announce ? 'assertive' : undefined}
        accessibilityRole={announce ? 'alert' : undefined}
        accessible={announce || undefined}
        style={styles.copy}
      >
        <Text
          accessibilityRole="header"
          style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
        >
          {title}
        </Text>
        <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
          {description}
        </Text>
      </View>
      {shouldShowAction ? (
        <Button label={actionLabel} onPress={onAction} variant="primary" />
      ) : null}
    </View>
  );
}

function getToneColor(tone: StatePanelTone, theme: ReturnType<typeof useAppTheme>): string {
  switch (tone) {
    case 'error':
      return theme.colors.critical;
    case 'offline':
      return theme.colors.low;
    case 'success':
      return theme.colors.healthy;
    case 'empty':
      return theme.colors.border;
  }
}

const styles = StyleSheet.create({
  copy: { gap: 8 },
  panel: {
    borderRadius: 18,
    borderWidth: 1,
    gap: 12,
    padding: 20,
  },
});
