import type { MobileReportCard } from '@procuremate/shared-types';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Icon } from '../../components/ui/icon';
import { useAppTheme } from '../../theme/use-app-theme';
import { buildSeriesModel } from './series-model';

const chartHeight = 72;
const chartWidth = 100;

export function ReportCard({
  card,
  onPress,
}: Readonly<{ card: MobileReportCard; onPress: () => void }>) {
  const theme = useAppTheme();
  const values = card.series.length === 0 ? 'no trend data' : card.series.join(', ');
  const change = card.deltaLabel === null ? 'no comparison' : `change ${card.deltaLabel}`;
  const unit = card.unit === null ? '' : ` ${card.unit}`;
  const label = `${card.title}, ${card.metric}${unit}, trend ${card.trend}, ${change}, values ${values}. ${card.takeaway}`;

  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({
        paddingVertical: theme.spacing.lg,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        flexDirection: 'row',
        alignItems: 'center',
        gap: theme.spacing.md,
        opacity: pressed ? 0.8 : 1,
      })}
    >
      <View style={styles.copy}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {card.title}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {card.metric}
          {unit}
          {card.deltaLabel ? ` · ${card.deltaLabel}` : ''}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {card.takeaway}
        </Text>
      </View>
      <Icon name="chevron" color={theme.colors.textMuted} size={18} />
    </Pressable>
  );
}

export function SeriesChart({ card }: Readonly<{ card: MobileReportCard }>) {
  const theme = useAppTheme();
  const model = buildSeriesModel(card.series, chartHeight);
  const color = accentColor(card.accent, theme);
  const useZeroBaseline = card.seriesKind !== 'line' && model.min === 0 && model.max === 0;
  const visualY = (value: number): number => (useZeroBaseline ? chartHeight : value);

  if (model.points.length === 0) {
    return (
      <View
        accessibilityLabel={`No trend data for ${card.title}`}
        accessibilityRole="text"
        style={[styles.emptyChart, { borderColor: theme.colors.border }]}
        testID={`series-${card.seriesKind}`}
      >
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          No trend yet
        </Text>
      </View>
    );
  }

  return (
    <View
      accessibilityLabel={`${card.title} trend chart, ${card.seriesKind}`}
      style={[styles.chart, { borderBottomColor: theme.colors.border }]}
      testID={`series-${card.seriesKind}`}
    >
      {card.seriesKind === 'area'
        ? model.points.map((point, index) => {
            const top = Math.max(0, Math.min(chartHeight, visualY(point.y)));
            const left = Math.max(0, Math.min(chartWidth - 8, point.x * chartWidth - 4));
            return (
              <View
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                key={`fill-${index}-${point.value}`}
                style={{
                  backgroundColor: color,
                  height: Math.max(0, chartHeight - top),
                  left,
                  opacity: 0.18,
                  position: 'absolute',
                  top,
                  width: 8,
                }}
                testID={`series-area-fill-${card.key}-${index}`}
              />
            );
          })
        : null}
      {card.seriesKind === 'line' || card.seriesKind === 'area'
        ? model.points.slice(0, -1).map((point, index) => {
            const next = model.points[index + 1];
            if (next === undefined) return null;
            const fromX = point.x * chartWidth;
            const toX = next.x * chartWidth;
            const deltaX = toX - fromX;
            const fromY = visualY(point.y);
            const toY = visualY(next.y);
            const deltaY = toY - fromY;
            const length = Math.hypot(deltaX, deltaY);
            const angle = Math.atan2(deltaY, deltaX);
            return (
              <View
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                key={`segment-${index}-${point.value}-${next.value}`}
                style={{
                  backgroundColor: color,
                  height: 2,
                  left: (fromX + toX - length) / 2,
                  opacity: card.seriesKind === 'area' ? 0.72 : 1,
                  position: 'absolute',
                  top: (fromY + toY) / 2 - 1,
                  transform: [{ rotate: `${angle}rad` }],
                  width: length,
                }}
                testID={`series-segment-${card.key}-${index}`}
              />
            );
          })
        : null}
      {model.points.map((point, index) => {
        const top = Math.max(0, Math.min(chartHeight - 8, visualY(point.y) - 4));
        const left = Math.max(0, Math.min(chartWidth - 8, point.x * chartWidth - 4));
        const pointLabel = `${card.title} data point ${index + 1}: ${point.value}`;
        if (card.seriesKind === 'bar') {
          const barHeight = point.value === 0 ? 0 : Math.max(8, chartHeight - top);
          return (
            <View
              accessibilityLabel={pointLabel}
              accessibilityRole="text"
              key={`${index}-${point.value}`}
              style={{
                backgroundColor: color,
                borderRadius: 3,
                height: barHeight,
                left,
                position: 'absolute',
                top: chartHeight - barHeight,
                width: 8,
              }}
              testID={`series-point-${card.key}-${index}`}
            />
          );
        }
        return (
          <View
            accessibilityLabel={pointLabel}
            accessibilityRole="text"
            key={`${index}-${point.value}`}
            style={{
              backgroundColor: color,
              borderRadius: 4,
              height: 8,
              left,
              opacity: card.seriesKind === 'area' ? 0.74 : 1,
              position: 'absolute',
              top,
              width: 8,
            }}
            testID={`series-point-${card.key}-${index}`}
          />
        );
      })}
    </View>
  );
}

function accentColor(
  accent: MobileReportCard['accent'],
  theme: ReturnType<typeof useAppTheme>,
): string {
  switch (accent) {
    case 'aqua':
      return theme.colors.aqua;
    case 'teal':
      return theme.colorScheme === 'dark' ? theme.colors.aqua : theme.colors.healthy;
    case 'violet':
      return theme.colors.move;
  }
}

const styles = StyleSheet.create({
  chart: { borderBottomWidth: 1, height: chartHeight, position: 'relative', width: chartWidth },
  copy: { flex: 1, gap: 5 },
  emptyChart: {
    alignItems: 'center',
    borderBottomWidth: 1,
    height: chartHeight,
    justifyContent: 'center',
    width: chartWidth,
  },
});
