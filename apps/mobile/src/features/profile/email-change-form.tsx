import { useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { z } from 'zod';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { useAppTheme } from '../../theme/use-app-theme';

export function EmailChangeForm({
  currentEmail,
  disabled = false,
  save,
}: Readonly<{
  currentEmail: string;
  disabled?: boolean;
  save: (email: string) => Promise<void>;
}>) {
  const theme = useAppTheme();
  const [email, setEmail] = useState(currentEmail);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const valid =
    z.string().email().safeParse(email.trim()).success &&
    email.trim().toLowerCase() !== currentEmail.toLowerCase();
  return (
    <View style={{ gap: 12 }}>
      <Input
        label="Email"
        keyboardType="email-address"
        autoCapitalize="none"
        autoComplete="email"
        value={email}
        onChangeText={(value) => {
          setEmail(value);
          setMessage(null);
        }}
        editable={!disabled && !pending}
      />
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        Confirm the email links to finish changing your sign-in address. Your current address stays
        active until confirmation.
      </Text>
      {message ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[theme.typography.body, { color: theme.colors.text }]}
        >
          {message}
        </Text>
      ) : null}
      <Button
        label="Change email"
        disabled={disabled || pending || !valid}
        loading={pending}
        loadingLabel="Sending confirmation"
        onPress={async () => {
          if (disabled || !valid || inFlight.current) return;
          inFlight.current = true;
          setPending(true);
          try {
            await save(email.trim());
            setMessage('Check your current and new email inboxes for confirmation links.');
          } catch {
            setMessage('Could not start the email change. Check your connection and try again.');
          } finally {
            inFlight.current = false;
            setPending(false);
          }
        }}
      />
    </View>
  );
}
