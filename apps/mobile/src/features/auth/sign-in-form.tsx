import { useState } from 'react';
import { Keyboard, Pressable, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { useAppTheme } from '../../theme/use-app-theme';
import { completeAuthCallback, type AuthCallbackDestination } from '../../lib/auth/callback';
import { signIn, startGoogleSignIn } from '../../lib/auth/client';
import { authStyles } from './auth-styles';
import { GoogleAuthButton } from './google-auth-button';
import { AppleAuthButton } from './apple-auth-button';
import { signInWithApple } from '../../lib/auth/apple';

type SignInFormProps = Readonly<{
  appleAction?: typeof signInWithApple;
  googleAction?: () => Promise<void>;
  onAuthenticated?: (destination: AuthCallbackDestination) => void;
  onCreateAccount: () => void;
  onForgotPassword: () => void;
  signInAction?: (email: string, password: string) => Promise<void>;
}>;

export function SignInForm({
  appleAction = signInWithApple,
  googleAction,
  onAuthenticated,
  onCreateAccount,
  onForgotPassword,
  signInAction = signIn,
}: SignInFormProps) {
  const theme = useAppTheme();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busyAction, setBusyAction] = useState<'password' | 'google' | 'apple' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = busyAction !== null;
  const canSubmit = email.trim() !== '' && password !== '' && !busy;

  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    Keyboard.dismiss();
    setBusyAction('password');
    setError(null);
    try {
      await signInAction(email.trim(), password);
      onAuthenticated?.('home');
    } catch (caught) {
      setError(friendlySignInError(caught));
    } finally {
      setBusyAction(null);
    }
  };

  const continueWithApple = async (): Promise<void> => {
    if (busy) return;
    setBusyAction('apple');
    setError(null);
    try {
      const result = await appleAction();
      if (result === 'signed_in') onAuthenticated?.('home');
    } catch {
      setError('Could not sign in with Apple. Please try again or use email.');
    } finally {
      setBusyAction(null);
    }
  };
  const continueWithGoogle = async (): Promise<void> => {
    if (busy) return;
    setBusyAction('google');
    setError(null);
    try {
      if (googleAction !== undefined) {
        await googleAction();
      } else {
        const callbackUrl = await startGoogleSignIn('home');
        const result = await completeAuthCallback(callbackUrl);
        onAuthenticated?.(result.destination);
      }
    } catch (caught) {
      setError(friendlySignInError(caught));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <View accessibilityState={{ busy }} style={authStyles.form}>
      <Input
        autoCapitalize="none"
        autoComplete="email"
        autoCorrect={false}
        keyboardType="email-address"
        label="Email"
        onChangeText={setEmail}
        placeholder="you@company.com"
        textContentType="emailAddress"
        testID="sign-in-email"
        value={email}
      />
      <View style={authStyles.field}>
        <View style={authStyles.passwordHeader}>
          <Text style={[theme.typography.caption, { color: theme.colors.text }]}>Password</Text>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={onForgotPassword}
            style={authStyles.link}
          >
            <Text style={[theme.typography.caption, { color: theme.colors.review }]}>
              Forgot password?
            </Text>
          </Pressable>
        </View>
        <Input
          accessibilityLabel="Password"
          autoCapitalize="none"
          autoComplete="current-password"
          autoCorrect={false}
          label=""
          onChangeText={setPassword}
          secureTextEntry={!showPassword}
          textContentType="password"
          testID="sign-in-password"
          value={password}
        />
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={() => setShowPassword((visible) => !visible)}
          style={authStyles.link}
        >
          <Text style={[theme.typography.caption, { color: theme.colors.review }]}>
            {showPassword ? 'Hide password' : 'Show password'}
          </Text>
        </Pressable>
      </View>
      <AppleAuthButton
        disabled={busy}
        loading={busyAction === 'apple'}
        onPress={continueWithApple}
      />
      <GoogleAuthButton
        disabled={busy}
        loading={busyAction === 'google'}
        onPress={continueWithGoogle}
      />
      {error === null ? null : (
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole="alert"
          style={[theme.typography.caption, { color: theme.colors.critical }]}
        >
          {error}
        </Text>
      )}
      <Button
        disabled={!canSubmit}
        label="Sign in"
        loading={busyAction === 'password'}
        loadingLabel="Signing in"
        onPress={submit}
      />
      <View style={authStyles.switchRow}>
        <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
          New to ProcureMate?{' '}
        </Text>
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={onCreateAccount}
          style={authStyles.link}
        >
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.review }]}>
            Create an account
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

function friendlySignInError(error: unknown): string {
  if (error instanceof Error) {
    if (/invalid login credentials/i.test(error.message)) return 'Wrong email or password.';
    if (/email not confirmed/i.test(error.message))
      return 'Please confirm your email — check your inbox for the link.';
    if (/network|failed to fetch/i.test(error.message))
      return 'Could not reach the server. Check your connection and try again.';
  }
  return 'Could not sign in. Please try again.';
}
