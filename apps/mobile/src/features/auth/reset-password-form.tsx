import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { updatePassword } from '../../lib/auth/client';
import { useAppTheme } from '../../theme/use-app-theme';
import { authStyles } from './auth-styles';

type ResetPasswordFormProps = Readonly<{
  onComplete: () => void;
  updatePasswordAction?: (password: string) => Promise<void>;
}>;

export function ResetPasswordForm({
  onComplete,
  updatePasswordAction = updatePassword,
}: ResetPasswordFormProps) {
  const theme = useAppTheme();
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const valid = password.length >= 8 && password === confirmation && !busy;

  const submit = async (): Promise<void> => {
    if (!valid) return;
    setBusy(true);
    setError(false);
    try {
      await updatePasswordAction(password);
      onComplete();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <View accessibilityState={{ busy }} style={authStyles.form}>
      <Input
        accessibilityLabel="New password"
        autoCapitalize="none"
        autoComplete="new-password"
        autoCorrect={false}
        hint="At least 8 characters."
        label="New password"
        onChangeText={setPassword}
        secureTextEntry={!showPassword}
        textContentType="newPassword"
        value={password}
      />
      <Input
        accessibilityLabel="Confirm new password"
        autoCapitalize="none"
        autoComplete="new-password"
        autoCorrect={false}
        error={
          confirmation !== '' && password !== confirmation ? 'Passwords do not match.' : undefined
        }
        label="Confirm new password"
        onChangeText={setConfirmation}
        secureTextEntry={!showPassword}
        textContentType="newPassword"
        value={confirmation}
      />
      <Pressable
        accessibilityRole="button"
        disabled={busy}
        onPress={() => setShowPassword((visible) => !visible)}
        style={authStyles.link}
      >
        <Text style={[theme.typography.caption, { color: theme.colors.review }]}>
          {showPassword ? 'Hide passwords' : 'Show passwords'}
        </Text>
      </Pressable>
      {error ? (
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole="alert"
          style={[theme.typography.caption, { color: theme.colors.critical }]}
        >
          Could not update your password. Please try again.
        </Text>
      ) : null}
      <Button
        disabled={!valid}
        label={error ? 'Try again' : 'Update password'}
        loading={busy}
        loadingLabel="Updating password"
        onPress={submit}
      />
    </View>
  );
}
