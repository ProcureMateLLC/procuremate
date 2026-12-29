import { Stack } from 'expo-router';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';

import { readNativeRuntimeConfig } from '../src/config/native-runtime';
import { StatePanel } from '../src/components/ui/state-panel';
import { LaunchScreen } from '../src/components/brand/launch-screen';
import { UpgradeRequiredPanel } from '../src/features/auth/upgrade-required-panel';
import { LegalConsentGate } from '../src/features/auth/legal-consent-gate';
import { initNativeObservability } from '../src/lib/observability/sentry';
import { AppProviders } from '../src/providers/app-providers';
import { CaptureQueueRunner } from '../src/providers/capture-queue-runner';
import { InvoiceQueueRunner } from '../src/providers/invoice-queue-runner';
import { NativeIntentProvider } from '../src/providers/native-intent-provider';
import { PushRegistrationRunner } from '../src/providers/push-registration-runner';
import {
  PreferencesProvider,
  useAppPreferences,
} from '../src/lib/preferences/preferences-provider';
import { AppThemeProvider } from '../src/theme/use-app-theme';
import {
  SessionBootstrapProvider,
  useSessionBootstrap,
} from '../src/providers/session-bootstrap-provider';

// Started before the tree renders so a crash during bootstrap is still reported.
initNativeObservability();

export default function RootLayout() {
  readNativeRuntimeConfig();
  const [nativeSplashHidden, setNativeSplashHidden] = useState(false);
  const onNativeSplashHidden = useCallback(() => setNativeSplashHidden(true), []);

  return (
    <AppProviders onNativeSplashHidden={onNativeSplashHidden}>
      <SessionBootstrapProvider>
        <NativeIntentProvider>
          <RootNavigator nativeSplashHidden={nativeSplashHidden} />
        </NativeIntentProvider>
      </SessionBootstrapProvider>
    </AppProviders>
  );
}

const LAUNCH_VISIBLE_MS = 1_500;

function RootNavigator({ nativeSplashHidden }: Readonly<{ nativeSplashHidden: boolean }>) {
  const { passwordResetAuthorized, retry, state } = useSessionBootstrap();
  const [launchFinished, setLaunchFinished] = useState(false);

  // The visible launch belongs to this mounted navigator, not auth transitions.
  // Starting after native dismissal prevents fast signed-out startup skipping it.
  useEffect(() => {
    if (!nativeSplashHidden) return;
    const timer = setTimeout(() => setLaunchFinished(true), LAUNCH_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [nativeSplashHidden]);

  let blockingPanel: ReactNode = null;

  if (!launchFinished) {
    blockingPanel = (
      <View style={[styles.overlay, { padding: 0 }]}>
        <LaunchScreen active={nativeSplashHidden} />
      </View>
    );
  } else if (!passwordResetAuthorized && state.status === 'checking') {
    blockingPanel = (
      <View style={styles.overlay}>
        <StatePanel
          title="Getting your workspace ready…"
          description="Loading your account and workspace."
        />
      </View>
    );
  } else if (!passwordResetAuthorized && state.status === 'consent_required') {
    blockingPanel = (
      <View style={styles.overlay}>
        <ScrollView contentContainerStyle={styles.upgradeContent}>
          <LegalConsentGate
            key={`${state.bootstrap.user.id}:${state.version}`}
            bootstrap={state.bootstrap}
            version={state.version}
            onAccepted={retry}
          />
        </ScrollView>
      </View>
    );
  } else if (!passwordResetAuthorized && state.status === 'retry') {
    blockingPanel = (
      <View style={styles.overlay}>
        <StatePanel
          actionLabel="Try again"
          description={state.message}
          onAction={retry}
          title="ProcureMate could not load"
          tone="error"
        />
      </View>
    );
  } else if (!passwordResetAuthorized && state.status === 'forbidden') {
    blockingPanel = (
      <View style={styles.overlay}>
        <StatePanel
          description={state.message}
          title="Workspace access is unavailable"
          tone="error"
        />
      </View>
    );
  } else if (!passwordResetAuthorized && state.status === 'upgrade_required') {
    blockingPanel = (
      <View style={styles.overlay}>
        <ScrollView contentContainerStyle={styles.upgradeContent}>
          <UpgradeRequiredPanel onRetry={retry} />
        </ScrollView>
      </View>
    );
  }

  const onboarding = state.status === 'onboarding';
  const ready = state.status === 'ready' || state.status === 'offline_cached';

  const preferenceScope =
    ready && state.bootstrap.organization !== null
      ? {
          userId: state.bootstrap.user.id,
          organizationId: state.bootstrap.organization.id,
        }
      : null;

  return (
    <PreferencesProvider scope={preferenceScope}>
      <AppliedTheme>
        <CaptureQueueRunner scope={preferenceScope} />
        <InvoiceQueueRunner scope={preferenceScope} />
        <PushRegistrationRunner
          enabled={state.status === 'ready' && state.bootstrap.capabilities.push_ios}
          scope={preferenceScope}
        />
        <View style={styles.root}>
          {state.status === 'offline_cached' ? (
            <View style={styles.offline}>
              <StatePanel
                actionLabel="Try again"
                description={
                  state.reason === 'offline'
                    ? 'Showing your last verified workspace while you are offline.'
                    : state.reason === 'server'
                      ? 'Showing your last verified workspace while the server recovers.'
                      : 'Showing your last verified workspace because the latest request timed out.'
                }
                onAction={retry}
                title={
                  state.reason === 'offline'
                    ? "You're offline"
                    : state.reason === 'server'
                      ? 'Workspace temporarily unavailable'
                      : 'Workspace request timed out'
                }
                tone={state.reason === 'offline' ? 'offline' : 'empty'}
              />
            </View>
          ) : null}
          <Stack screenOptions={{ headerShown: false }}>
            <Stack.Screen name="(auth)" />
            <Stack.Screen name="auth/callback" />
            <Stack.Protected guard={ready || onboarding}>
              <Stack.Screen name="account-deletion" />
            </Stack.Protected>
            <Stack.Protected guard={onboarding}>
              <Stack.Screen name="(onboarding)" />
            </Stack.Protected>
            <Stack.Protected guard={ready}>
              <Stack.Screen name="(tabs)" />
              <Stack.Screen name="timeline" />
              <Stack.Screen name="reports" />
              <Stack.Screen name="reports/[reportKey]" />
              <Stack.Screen name="requests" />
              <Stack.Screen name="requests/[requestId]" />
              <Stack.Screen name="receiving" />
              <Stack.Screen name="receiving/[receivingId]" />
              <Stack.Screen name="argus" />
              <Stack.Screen name="notifications" />
              <Stack.Screen name="notifications/[notificationId]" />
              <Stack.Screen name="profile" />
              <Stack.Screen name="ai-usage" />
              <Stack.Screen name="settings" />
              <Stack.Screen name="workspace" />
              <Stack.Screen name="locations" />
              <Stack.Screen name="stock-limits" />
              <Stack.Screen name="suppliers" />
              <Stack.Screen name="team" />
              <Stack.Screen name="billing" />
              <Stack.Screen name="notification-rules" />
              <Stack.Screen name="invoices" />
              <Stack.Screen name="invoices/[invoiceId]" />
              <Stack.Screen name="cameras" />
              <Stack.Screen name="help" />
              <Stack.Screen name="compare/[itemId]" />
              <Stack.Screen name="checkout" />
            </Stack.Protected>
          </Stack>
          {blockingPanel}
        </View>
      </AppliedTheme>
    </PreferencesProvider>
  );
}

function AppliedTheme({ children }: Readonly<{ children: ReactNode }>) {
  const { preferences } = useAppPreferences();
  return <AppThemeProvider preferences={preferences}>{children}</AppThemeProvider>;
}

const styles = StyleSheet.create({
  upgradeContent: {
    flexGrow: 1,
    justifyContent: 'center',
  },
  offline: {
    padding: 12,
  },
  root: {
    flex: 1,
  },
  overlay: {
    bottom: 0,
    flex: 1,
    justifyContent: 'center',
    left: 0,
    padding: 24,
    position: 'absolute',
    right: 0,
    top: 0,
    zIndex: 1,
  },
});
