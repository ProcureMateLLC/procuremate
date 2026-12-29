import type { MobileRequest } from '@procuremate/shared-types';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Icon } from '../../components/ui/icon';
import { StatusPill } from '../../components/ui/status-pill';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatRequestDate, requestProgressCopy, requestStatusPresentation } from './presentation';

export function RequestRow({
  onPress,
  request,
}: Readonly<{ onPress: (requestId: string) => void; request: MobileRequest }>) {
  const theme = useAppTheme();
  const status = requestStatusPresentation(request.status);
  const progress = requestProgressCopy(request);
  const label = `${request.productName}, ${request.requestedQuantity} requested by ${request.requestedBy} for ${request.destination}, ${status.label}. ${progress}`;

  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      onPress={() => onPress(request.id)}
      style={({ pressed }) => ({
        paddingVertical: theme.spacing.lg,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        opacity: pressed ? 0.8 : 1,
      })}
    >
      <View style={[styles.row, { gap: theme.spacing.md }]}>
        <View style={styles.copy}>
          <View style={{ gap: theme.spacing.sm }}>
            <Text style={[theme.typography.bodyStrong, styles.title, { color: theme.colors.text }]}>
              {request.productName}
            </Text>
            <StatusPill kind={status.kind} label={status.label} />
          </View>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {`${request.requestedQuantity} requested by ${request.requestedBy} · ${formatRequestDate(request.requestedAt)}`}
          </Text>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {request.destination}
          </Text>
          <Text style={[theme.typography.body, { color: theme.colors.text }]}>{progress}</Text>
        </View>
        <Icon name="chevron" color={theme.colors.textMuted} size={18} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  copy: { flex: 1, gap: 4 },
  row: { alignItems: 'center', flexDirection: 'row' },
  title: { flex: 1 },
});
