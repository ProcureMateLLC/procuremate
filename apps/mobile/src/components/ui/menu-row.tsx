import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useAppTheme } from '../../theme/use-app-theme';
import { Icon, type IconName } from './icon';

export function MenuRow({
  title,
  detail,
  icon = 'chevron',
  onPress,
  expanded,
}: Readonly<{
  title: string;
  detail?: string;
  icon?: IconName;
  onPress: () => void;
  expanded?: boolean;
}>) {
  const theme = useAppTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={detail ? `${title}. ${detail}` : title}
      accessibilityState={expanded === undefined ? undefined : { expanded }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        { borderBottomColor: theme.colors.border, opacity: pressed ? 0.65 : 1 },
      ]}
    >
      <View style={styles.copy}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>{title}</Text>
        {detail ? (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {detail}
          </Text>
        ) : null}
      </View>
      <Icon name={icon} size={20} color={theme.colors.textMuted} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 15,
    paddingVertical: 16,
    minHeight: 65,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  copy: { flex: 1, gap: 4 },
});
