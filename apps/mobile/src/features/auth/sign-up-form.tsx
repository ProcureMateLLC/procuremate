import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { completeAuthCallback, type AuthCallbackDestination } from '../../lib/auth/callback';
import { signUp, startGoogleSignIn, type SignUpInput } from '../../lib/auth/client';
import { useAppTheme } from '../../theme/use-app-theme';
import { authStyles } from './auth-styles';
import { GoogleAuthButton } from './google-auth-button';
import { AppleAuthButton } from './apple-auth-button';
import { signInWithApple } from '../../lib/auth/apple';

type SignUpFormProps = Readonly<{
  appleAction?: typeof signInWithApple;
  googleAction?: () => Promise<void>;
  onAuthenticated?: (destination: AuthCallbackDestination) => void;
  onBack: () => void;
  signUpAction?: (input: SignUpInput) => Promise<'signed_in' | 'confirm_email'>;
}>;

export function SignUpForm({
  appleAction = signInWithApple,
  googleAction,
  onAuthenticated,
  onBack,
  signUpAction = signUp,
}: SignUpFormProps) {
  const theme = useAppTheme();
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busyAction, setBusyAction] = useState<'password' | 'google' | 'apple' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmationSent, setConfirmationSent] = useState(false);
  const busy = busyAction !== null;
  const canSubmit = fullName.trim() !== '' && email.trim() !== '' && password.length >= 8 && !busy;

  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    setBusyAction('password');
    setError(null);
    try {
      const outcome = await signUpAction({
        email: email.trim(),
        fullName: fullName.trim(),
        password,
      });
      if (outcome === 'confirm_email') {
        setConfirmationSent(true);
      } else onAuthenticated?.('onboarding');
    } catch (caught) {
      setError(friendlySignUpError(caught));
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
      if (result === 'signed_in') onAuthenticated?.('onboarding');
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
        const callbackUrl = await startGoogleSignIn('onboarding');
        const result = await completeAuthCallback(callbackUrl);
        onAuthenticated?.(result.destination);
      }
    } catch (caught) {
      setError(friendlySignUpError(caught));
    } finally {
      setBusyAction(null);
    }
  };

  if (confirmationSent) {
    return (
      <View style={authStyles.form}>
        <Text
          accessibilityLiveRegion="polite"
          style={[theme.typography.body, { color: theme.colors.text }]}
        >
          Check your inbox to confirm your account, then return here to sign in.
        </Text>
        <Button label="Back to sign in" onPress={onBack} variant="secondary" />
      </View>
    );
  }

  return (
    <View accessibilityState={{ busy }} style={authStyles.form}>
      <Input
        autoComplete="name"
        label="Full name"
        onChangeText={setFullName}
        textContentType="name"
        value={fullName}
      />
      <Input
        autoCapitalize="none"
        autoComplete="email"
        autoCorrect={false}
        keyboardType="email-address"
        label="Email"
        onChangeText={setEmail}
        placeholder="you@company.com"
        textContentType="emailAddress"
        value={email}
      />
      <View style={authStyles.field}>
        <Input
          accessibilityLabel="Password"
          autoCapitalize="none"
          autoComplete="new-password"
          autoCorrect={false}
          hint="At least 8 characters."
          label="Password"
          onChangeText={setPassword}
          secureTextEntry={!showPassword}
          textContentType="newPassword"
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
      {error === null ? null : (
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole="alert"
          style={[theme.typography.caption, { color: theme.colors.critical }]}
        >
          {error}
        </Text>
      )}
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
      <Button
        disabled={!canSubmit}
        label="Create account"
        loading={busyAction === 'password'}
        loadingLabel="Creating account"
        onPress={submit}
      />
      <Button disabled={busy} label="Back to sign in" onPress={onBack} variant="quiet" />
    </View>
  );
}

function friendlySignUpError(error: unknown): string {
  if (error instanceof Error) {
    if (/password should be at least|weak password/i.test(error.message))
      return 'Password must be at least 8 characters.';
    if (/network|failed to fetch/i.test(error.message))
      return 'Could not reach the server. Check your connection and try again.';
  }
  return 'Could not create your account. Please try again.';
}
