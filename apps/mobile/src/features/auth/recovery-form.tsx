import { useState } from 'react';
import { Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { sendRecovery } from '../../lib/auth/client';
import { useAppTheme } from '../../theme/use-app-theme';
import { authStyles } from './auth-styles';

type RecoveryFormProps = Readonly<{
  onBack: () => void;
  sendRecoveryAction?: (email: string) => Promise<void>;
}>;

export function RecoveryForm({ onBack, sendRecoveryAction = sendRecovery }: RecoveryFormProps) {
  const theme = useAppTheme();
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [sent, setSent] = useState(false);
  const canSubmit = email.trim() !== '' && !busy;

  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    setBusy(true);
    setError(false);
    try {
      await sendRecoveryAction(email.trim());
      setSent(true);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    return (
      <View style={authStyles.form}>
        <Text
          accessibilityLiveRegion="polite"
          style={[theme.typography.body, { color: theme.colors.text }]}
        >
          If an account exists for that email, a reset link is on its way.
        </Text>
        <Button label="Back to sign in" onPress={onBack} variant="secondary" />
      </View>
    );
  }

  return (
    <View accessibilityState={{ busy }} style={authStyles.form}>
      <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
        Enter your email and we’ll send a secure password-reset link.
      </Text>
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
      {error ? (
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole="alert"
          style={[theme.typography.caption, { color: theme.colors.critical }]}
        >
          Could not send a reset link. Check your connection and try again.
        </Text>
      ) : null}
      <Button
        disabled={!canSubmit}
        label={error ? 'Try again' : 'Send reset link'}
        loading={busy}
        loadingLabel="Sending reset link"
        onPress={submit}
      />
      <Button disabled={busy} label="Back to sign in" onPress={onBack} variant="quiet" />
    </View>
  );
}
