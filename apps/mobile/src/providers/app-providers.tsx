import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useFonts } from 'expo-font';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect, useMemo, useState, type PropsWithChildren } from 'react';
import { createContext, useContext } from 'react';
import { AppState, StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { StatePanel } from '../components/ui/state-panel';
import { restockCart } from '../features/buy/restock-cart';
import { mobileSnapshotStore } from '../lib/offline/runtime-snapshots';
import { purgeRuntimeCaptureScope } from '../lib/offline/runtime-capture-queue';
import { purgeRuntimeInvoiceScope } from '../lib/offline/runtime-invoice-queue';
import type { SnapshotStore } from '../lib/offline/snapshot-store';
import { createRuntimeSignOutCleanup } from '../lib/auth/session-cleanup';
import type { SignOutCleanup } from '../lib/auth/client';
import { unregisterCurrentIosDevice } from '../lib/notifications/push';
import type { MobileProductQueryScope } from '../lib/query/query-key';
import { AppThemeProvider } from '../theme/use-app-theme';

type AppProvidersProps = PropsWithChildren<Readonly<{ onNativeSplashHidden?: () => void }>>;

type SplashAttemptOutcome =
  Readonly<{ status: 'ready' }> | Readonly<{ error: Error; status: 'error' }>;

type SplashAttempt = Readonly<{
  outcome: Promise<SplashAttemptOutcome>;
}>;

const initialSplashAttempt = createSplashAttempt();
type MobileRuntime = Readonly<{
  clearLocalCache: (scope: MobileProductQueryScope) => Promise<void>;
  createSignOutCleanup: (
    scope: MobileProductQueryScope,
    options?: Readonly<{ pushEnabled: boolean }>,
  ) => SignOutCleanup;
  snapshots: SnapshotStore;
}>;
const MobileRuntimeContext = createContext<MobileRuntime | null>(null);

export function createRuntimeCacheClear({
  clearQueries,
  clearSnapshots,
}: Readonly<{
  clearQueries: () => void;
  clearSnapshots: (scope: MobileProductQueryScope) => Promise<void>;
}>) {
  return async (scope: MobileProductQueryScope): Promise<void> => {
    clearQueries();
    await clearSnapshots(scope);
  };
}

export function useMobileRuntime() {
  return useContext(MobileRuntimeContext);
}

export function AppProviders({ children, onNativeSplashHidden }: AppProvidersProps) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: 1,
            staleTime: 30_000,
          },
        },
      }),
  );
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [splashAttempt, setSplashAttempt] = useState(initialSplashAttempt);
  const clearLocalCache = useMemo(
    () =>
      createRuntimeCacheClear({
        clearQueries: () => queryClient.clear(),
        clearSnapshots: (scope) => mobileSnapshotStore.clearScope(scope),
      }),
    [queryClient],
  );
  const runtime = useMemo<MobileRuntime>(
    () => ({
      clearLocalCache,
      createSignOutCleanup: (scope, options) =>
        createRuntimeSignOutCleanup({
          clearCaptureData: async (target) => {
            await Promise.all([purgeRuntimeCaptureScope(target), purgeRuntimeInvoiceScope(target)]);
          },
          clearPendingUiState: async () => {
            const { pendingNativeIntentStore } = await import('../lib/navigation/native-intent');
            await pendingNativeIntentStore.take();
          },
          clearQueries: () => queryClient.clear(),
          // The Restock cart goes too: its lines name the workspace's products,
          // stores and prices. "Clear downloaded data" keeps it — the person
          // chose those stores; nothing there was downloaded.
          clearSnapshots: async (target) => {
            await Promise.all([mobileSnapshotStore.clearScope(target), restockCart.clear(target)]);
          },
          deregisterDevice: options?.pushEnabled ? unregisterCurrentIosDevice : undefined,
          scope,
        }),
      snapshots: mobileSnapshotStore,
    }),
    [clearLocalCache, queryClient],
  );

  useEffect(() => {
    focusManager.setFocused(AppState.currentState === 'active');
    const subscription = AppState.addEventListener('change', (status) => {
      focusManager.setFocused(status === 'active');
    });

    return () => {
      subscription.remove();
      focusManager.setFocused(undefined);
    };
  }, []);

  const retryStartup = () => {
    setSplashAttempt(createSplashAttempt());
    setRetryAttempt((attempt) => attempt + 1);
  };

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <QueryClientProvider client={queryClient}>
          <MobileRuntimeContext.Provider value={runtime}>
            <AppThemeProvider>
              <FontGate
                key={retryAttempt}
                onNativeSplashHidden={onNativeSplashHidden}
                onRetry={retryStartup}
                splashAttempt={splashAttempt}
              >
                {children}
              </FontGate>
            </AppThemeProvider>
          </MobileRuntimeContext.Provider>
        </QueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

function FontGate({
  children,
  onNativeSplashHidden,
  onRetry,
  splashAttempt,
}: PropsWithChildren<
  Readonly<{
    onNativeSplashHidden?: () => void;
    onRetry: () => void;
    splashAttempt: SplashAttempt;
  }>
>) {
  const [fontsLoaded, fontError] = useFonts({
    DMSans: require('../../assets/fonts/DM-Sans-Variable.ttf'),
    Manrope: require('../../assets/fonts/Manrope-Variable.ttf'),
  });
  const [splashOutcome, setSplashOutcome] = useState<SplashAttemptOutcome | null>(null);
  const [laidOut, setLaidOut] = useState(false);

  useEffect(() => {
    let isCurrentAttempt = true;

    void splashAttempt.outcome.then((outcome) => {
      if (isCurrentAttempt) {
        setSplashOutcome(outcome);
      }
    });

    return () => {
      isCurrentAttempt = false;
    };
  }, [splashAttempt]);

  const splashError = splashOutcome?.status === 'error' ? splashOutcome.error : null;

  useEffect(() => {
    if (!laidOut || !fontsLoaded || splashOutcome?.status !== 'ready' || splashError !== null) {
      return;
    }

    let isCurrentAttempt = true;

    void SplashScreen.hideAsync().then(
      () => {
        if (isCurrentAttempt) onNativeSplashHidden?.();
      },
      (error: unknown) => {
        if (isCurrentAttempt) {
          setSplashOutcome({ error: toError(error), status: 'error' });
        }
      },
    );

    return () => {
      isCurrentAttempt = false;
    };
  }, [fontsLoaded, laidOut, onNativeSplashHidden, splashError, splashOutcome]);

  const startupError = splashError ?? fontError;

  if (startupError !== null) {
    return (
      <View style={styles.failure}>
        <StatePanel
          actionLabel="Try again"
          description={startupError.message}
          onAction={onRetry}
          title="ProcureMate could not start"
          tone="error"
        />
      </View>
    );
  }

  return fontsLoaded && splashOutcome?.status === 'ready' ? (
    <View onLayout={() => setLaidOut(true)} style={styles.root} testID="startup-content">
      {children}
    </View>
  ) : null;
}

function createSplashAttempt(): SplashAttempt {
  try {
    return {
      outcome: SplashScreen.preventAutoHideAsync().then(
        () => ({ status: 'ready' }),
        (error: unknown) => ({ error: toError(error), status: 'error' }),
      ),
    };
  } catch (error) {
    return {
      outcome: Promise.resolve({ error: toError(error), status: 'error' }),
    };
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

const styles = StyleSheet.create({
  failure: {
    flex: 1,
    justifyContent: 'center',
    padding: 24,
  },
  root: {
    flex: 1,
  },
});
