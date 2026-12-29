import { StatusBar } from 'expo-status-bar';
import type { PropsWithChildren } from 'react';
import { StyleSheet } from 'react-native';
import { SafeAreaView, type Edge } from 'react-native-safe-area-context';

import { useAppTheme } from '../../theme/use-app-theme';

type AppScreenProps = PropsWithChildren<
  Readonly<{
    edges?: readonly Edge[];
  }>
>;

const defaultEdges: readonly Edge[] = ['top', 'right', 'bottom', 'left'];

export function AppScreen({ children, edges = defaultEdges }: AppScreenProps) {
  const theme = useAppTheme();

  return (
    <SafeAreaView edges={edges} style={[styles.screen, { backgroundColor: theme.colors.canvas }]}>
      <StatusBar style={theme.colorScheme === 'dark' ? 'light' : 'dark'} />
      {children}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
});
