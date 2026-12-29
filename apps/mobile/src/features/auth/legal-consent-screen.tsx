import { useState } from 'react';
import { Text, View } from 'react-native';
import { Button } from '../../components/ui/button';
import { useAppTheme } from '../../theme/use-app-theme';
import { acceptLegalConsent } from '../../lib/auth/legal-consent';
import { TermsAcceptance } from './terms-acceptance';
import { authStyles } from './auth-styles';

export function LegalConsentScreen({
  userId,
  version,
  onAccepted,
  onSignOut,
  save = acceptLegalConsent,
}: Readonly<{
  userId: string;
  version: string;
  onAccepted: () => void;
  onSignOut: () => Promise<void>;
  save?: typeof acceptLegalConsent;
}>) {
  const theme = useAppTheme();
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit() {
    if (!accepted || busy) return;
    setBusy(true);
    setError(null);
    try {
      await save(userId, version);
      onAccepted();
    } catch {
      setError('We could not save your acceptance. Please try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={authStyles.form}>
      <Text
        accessibilityRole="header"
        style={[theme.typography.title, { color: theme.colors.text }]}
      >
        Review our terms
      </Text>
      <Text style={[theme.typography.body, { color: theme.colors.text }]}>
        Please accept our Terms and Privacy Policy to continue. We save this to your account, so you
        only need to do it again when they change.
      </Text>
      <TermsAcceptance accepted={accepted} disabled={busy} onChange={setAccepted} />
      {error ? (
        <Text
          accessibilityRole="alert"
          style={[theme.typography.caption, { color: theme.colors.critical }]}
        >
          {error}
        </Text>
      ) : null}
      <Button
        label="Agree and continue"
        disabled={!accepted || busy}
        loading={busy}
        onPress={submit}
      />
      <Button
        label="Sign out"
        variant="quiet"
        disabled={busy}
        onPress={async () => {
          if (busy) return;
          setBusy(true);
          setError(null);
          try {
            await onSignOut();
          } catch {
            setError('Could not sign out. Please try again.');
          } finally {
            setBusy(false);
          }
        }}
      />
    </View>
  );
}
