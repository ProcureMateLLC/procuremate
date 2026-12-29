import { KeyboardAvoidingView, Platform, ScrollView, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { BrandIllustration } from '../../components/brand/brand-illustration';
import { AppScreen } from '../../components/ui/app-screen';
import { useAppTheme } from '../../theme/use-app-theme';
import { authStyles } from './auth-styles';
import { RecoveryForm } from './recovery-form';
import { ResetPasswordForm } from './reset-password-form';
import { SignInForm } from './sign-in-form';
import { SignUpForm } from './sign-up-form';

export type AuthScreenMode = 'sign_in' | 'sign_up' | 'recovery' | 'reset_password';
export type AuthNavigationTarget = 'sign_in' | 'sign_up' | 'recovery' | 'onboarding' | 'home';

type AuthScreenProps = Readonly<{
  mode: AuthScreenMode;
  onNavigate: (target: AuthNavigationTarget) => void;
}>;

export function AuthScreen({ mode, onNavigate }: AuthScreenProps) {
  const theme = useAppTheme();
  const title =
    mode === 'sign_up'
      ? 'A clearer picture\nof your supplies.'
      : mode === 'recovery'
        ? 'Let’s get you\nback in.'
        : mode === 'reset_password'
          ? 'A fresh start.'
          : 'Welcome back.';

  return (
    <AppScreen>
      <ScreenHeader
        title=""
        onBack={mode === 'sign_in' ? undefined : () => onNavigate('sign_in')}
      />
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={{ backgroundColor: theme.colors.canvas, flex: 1 }}
      >
        <ScrollView contentContainerStyle={authStyles.page} keyboardShouldPersistTaps="handled">
          <View style={authStyles.hero}>
            <Text
              accessibilityRole="header"
              style={[theme.typography.display, { color: theme.colors.text }]}
            >
              {title}
            </Text>
            <BrandIllustration kind={mode} />
          </View>
          <View style={[authStyles.card, { backgroundColor: theme.colors.surface }]}>
            {mode === 'sign_in' ? (
              <SignInForm
                onAuthenticated={(destination) =>
                  onNavigate(destination === 'onboarding' ? 'onboarding' : 'home')
                }
                onCreateAccount={() => onNavigate('sign_up')}
                onForgotPassword={() => onNavigate('recovery')}
              />
            ) : null}
            {mode === 'sign_up' ? (
              <SignUpForm
                onAuthenticated={() => onNavigate('onboarding')}
                onBack={() => onNavigate('sign_in')}
              />
            ) : null}
            {mode === 'recovery' ? <RecoveryForm onBack={() => onNavigate('sign_in')} /> : null}
            {mode === 'reset_password' ? (
              <ResetPasswordForm onComplete={() => onNavigate('home')} />
            ) : null}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </AppScreen>
  );
}
