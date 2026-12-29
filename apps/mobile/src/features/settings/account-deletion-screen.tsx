import { useEffect, useRef, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import type { AccountDeletionStatus } from '../../lib/api/account-deletion';
import { useAppTheme } from '../../theme/use-app-theme';

export function AccountDeletionScreen({
  email,
  load,
  request,
  cancel,
  onBack,
}: Readonly<{
  email: string;
  load: () => Promise<AccountDeletionStatus>;
  request: () => Promise<AccountDeletionStatus>;
  cancel: () => Promise<AccountDeletionStatus>;
  onBack: () => void;
}>) {
  const theme = useAppTheme();
  const [status, setStatus] = useState<AccountDeletionStatus | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    void load()
      .then((value) => {
        if (active.current) setStatus(value);
      })
      .catch(() => {
        if (active.current) setError('Connect to the internet and try again.');
      });
    return () => {
      active.current = false;
    };
  }, [load]);

  const perform = async (action: () => Promise<AccountDeletionStatus>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      if (active.current) {
        setStatus(next);
        setConfirmation('');
      }
    } catch {
      if (active.current)
        setError('We could not confirm that change. Check your connection and try again.');
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  };

  return (
    <AppScreen>
      <ScreenHeader title="Account deletion" onBack={onBack} />
      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 22, paddingBottom: 24, gap: theme.spacing.lg }}
      >
        <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>{email}</Text>
        {error ? (
          <StatePanel
            title="Could not update your request"
            description={error}
            tone="error"
            actionLabel="Check status"
            onAction={() => void perform(load)}
          />
        ) : null}
        {status === null && !error ? (
          <StatePanel
            title="Checking your account"
            description="Loading your deletion request status."
          />
        ) : null}
        {status?.enabled === false ? (
          <StatePanel
            title="Account deletion is not available yet"
            description="Please check again later. No deletion request has been submitted from this screen."
            actionLabel="Check again"
            onAction={() => void perform(load)}
          />
        ) : null}
        {status?.enabled && status.status === 'pending' ? (
          <View style={{ gap: theme.spacing.lg }}>
            <StatePanel
              title="Deletion requested"
              description="Your request has been saved for review. Your account has not been deleted. We will complete deletion within 30 days and confirm by email. You can cancel while the request is pending."
              tone="success"
            />
            <Button
              label="Cancel deletion request"
              disabled={busy}
              onPress={() => void perform(cancel)}
              variant="secondary"
            />
          </View>
        ) : null}
        {status?.enabled && status.status === 'processing' ? (
          <StatePanel
            title="Deletion is being processed"
            description="Your account deletion is being completed. We will confirm by email when it is finished."
          />
        ) : null}
        {status?.enabled && (status.status === 'none' || status.status === 'cancelled') ? (
          <View style={{ gap: theme.spacing.lg }}>
            {status.status === 'cancelled' ? (
              <StatePanel
                title="Deletion cancelled"
                description="Your account remains active."
                tone="success"
              />
            ) : null}
            <Text style={[theme.typography.body, { color: theme.colors.text }]}>
              Request permanent deletion of your account and associated personal data. Your
              teammates&apos; accounts will stay active. Workspace ownership, shared records and any
              required retention will be reviewed before completion.
            </Text>
            <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
              We complete requests within 30 days and confirm by email. Your workspace subscription
              is separate; requesting deletion does not cancel it. You can cancel a pending request
              here.
            </Text>
            <Input
              label="Type DELETE MY ACCOUNT to confirm"
              placeholder="DELETE MY ACCOUNT"
              value={confirmation}
              onChangeText={setConfirmation}
              autoCapitalize="characters"
              autoCorrect={false}
              editable={!busy}
            />
            <Button
              label="Confirm deletion request"
              variant="danger"
              disabled={busy || confirmation !== 'DELETE MY ACCOUNT'}
              onPress={() => {
                if (confirmation === 'DELETE MY ACCOUNT') void perform(request);
              }}
            />
          </View>
        ) : null}
      </ScrollView>
    </AppScreen>
  );
}
