import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { BrandIllustration } from '../../components/brand/brand-illustration';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import {
  AuthCallbackRestartError,
  completeAuthCallback,
  type AuthCallbackDestination,
  type AuthCallbackResult,
} from '../../lib/auth/callback';
import type { AuthRestartTarget } from '../../lib/auth/auth-intent';
import { useAppTheme } from '../../theme/use-app-theme';
import { authStyles } from './auth-styles';

type AuthCallbackScreenProps = Readonly<{
  completeAction?: (url: string) => Promise<AuthCallbackResult>;
  onNavigate: (destination: AuthCallbackDestination) => void;
  onRestart: (target: AuthRestartTarget) => void;
  url: string | null;
}>;

export function AuthCallbackScreen({
  completeAction = completeAuthCallback,
  onNavigate,
  onRestart,
  url,
}: AuthCallbackScreenProps) {
  const theme = useAppTheme();
  const [restartTarget, setRestartTarget] = useState<AuthRestartTarget>('sign_in');
  const [phase, setPhase] = useState<'processing' | 'error'>('processing');

  useEffect(() => {
    if (url === null) return;

    let active = true;
    void completeAction(url).then(
      (result) => {
        if (active) onNavigate(result.destination);
      },
      (error) => {
        if (active) {
          if (error instanceof AuthCallbackRestartError) {
            setRestartTarget(error.restartTarget);
          }
          setPhase('error');
        }
      },
    );

    return () => {
      active = false;
    };
  }, [completeAction, onNavigate, url]);

  const missingUrl = url === null;
  const hasError = missingUrl || phase === 'error';

  return (
    <AppScreen>
      <ScreenHeader title="Finishing sign-in" />
      <View style={[authStyles.page, { backgroundColor: theme.colors.surface }]}>
        <View style={[authStyles.card, { backgroundColor: theme.colors.surface }]}>
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            Finishing authentication
          </Text>
          <BrandIllustration kind="callback" />
          {hasError ? (
            <>
              <Text
                accessibilityLiveRegion="polite"
                accessibilityRole="alert"
                style={[theme.typography.body, { color: theme.colors.critical }]}
              >
                Could not finish authentication. Start again to continue.
              </Text>
              <Button
                label="Start over"
                onPress={() => onRestart(restartTarget)}
                variant="secondary"
              />
            </>
          ) : (
            <Text
              accessibilityLiveRegion="polite"
              style={[theme.typography.body, { color: theme.colors.textMuted }]}
            >
              Securely completing your sign-in…
            </Text>
          )}
        </View>
      </View>
    </AppScreen>
  );
}
