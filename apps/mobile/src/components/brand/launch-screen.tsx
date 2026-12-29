import { useEffect, useState } from 'react';
import { Animated, Image, StyleSheet, Text, View } from 'react-native';

import { useAppTheme } from '../../theme/use-app-theme';
import { ProcureMateMark } from './procuremate-mark';

const supplies = [
  require('../../../assets/brand/supply-0.png'),
  require('../../../assets/brand/supply-1.png'),
  require('../../../assets/brand/supply-2.png'),
];

/** One brief cold-launch presentation over the already mounted navigator. */
export function LaunchScreen({ active = true }: Readonly<{ active?: boolean }>) {
  const theme = useAppTheme();
  const [sweep] = useState(() => new Animated.Value(-40));

  useEffect(() => {
    if (!active || theme.reducedMotion) return;
    sweep.setValue(-40);
    const animation = Animated.timing(sweep, {
      toValue: 260,
      duration: 1200,
      useNativeDriver: true,
      isInteraction: false,
    });
    animation.start();
    return () => animation.stop();
  }, [active, sweep, theme.reducedMotion]);

  return (
    <View style={[styles.page, { backgroundColor: theme.colors.surface }]}>
      <ProcureMateMark
        kind="wordmark"
        size={36}
        variant={theme.colorScheme === 'dark' ? 'white' : 'navy'}
      />
      <View
        accessible
        accessibilityRole="image"
        accessibilityLabel="Supply boxes, wipes and soap on a shelf"
        style={styles.shelf}
      >
        <View style={[styles.backdrop, { backgroundColor: theme.colors.aquaSoft }]} />
        <View style={styles.supplies}>
          {supplies.map((source, index) => (
            <Image key={index} source={source} resizeMode="contain" style={styles.supply} />
          ))}
        </View>
        <View style={[styles.edge, { backgroundColor: theme.colors.border }]} />
        {!theme.reducedMotion ? (
          <Animated.View
            testID="launch-sweep"
            style={[
              styles.sweep,
              { backgroundColor: theme.colors.aqua, transform: [{ translateX: sweep }] },
            ]}
          />
        ) : null}
      </View>
      <Text
        accessibilityRole="header"
        style={[theme.typography.title, styles.centered, { color: theme.colors.text }]}
      >
        A little clarity for your day.
      </Text>
      <Text
        accessibilityLiveRegion="polite"
        style={[theme.typography.body, styles.centered, { color: theme.colors.textMuted }]}
      >
        Getting your workspace ready…
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 24, padding: 24 },
  centered: { textAlign: 'center' },
  shelf: { width: 264, height: 176, overflow: 'hidden', justifyContent: 'flex-end' },
  backdrop: { position: 'absolute', width: 236, height: 140, borderRadius: 70, left: 14, top: 12 },
  supplies: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'center' },
  supply: { width: 88, height: 120 },
  edge: { height: 8, borderRadius: 4, marginBottom: 12 },
  sweep: { position: 'absolute', width: 36, top: 16, bottom: 12, opacity: 0.18 },
});
