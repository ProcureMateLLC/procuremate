import { useState } from 'react';
import { ScrollView, Switch, Text, View } from 'react-native';
import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import type { NotificationRules } from '../../lib/api/notification-rules';
import { useAppTheme } from '../../theme/use-app-theme';

const rules: readonly [keyof NotificationRules, string, string][] = [
  ['notify_low_stock', 'Low stock', 'Email managers when supplies need attention.'],
  ['notify_camera_offline', 'Camera offline', 'Email managers when a camera stops reporting.'],
  ['notify_review_queue', 'Counts to review', 'Show review reminders in the app.'],
  ['notify_daily_summary', 'Daily summary', 'Email managers a summary of workspace activity.'],
];

export function NotificationRulesScreen({
  initial,
  disabled,
  onBack,
  onSave,
}: Readonly<{
  initial: NotificationRules;
  disabled: boolean;
  onBack: () => void;
  onSave: (value: NotificationRules) => Promise<string>;
}>) {
  const theme = useAppTheme();
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  return (
    <AppScreen>
      <ScreenHeader title="Notification rules" onBack={onBack} backLabel="Back to Settings" />
      <ScrollView contentContainerStyle={{ gap: 16, paddingHorizontal: 22, paddingBottom: 24 }}>
        <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
          Choose the alerts your team receives. Changes apply to the whole workspace.
        </Text>
        {rules.map(([key, label, description]) => (
          <View
            key={key}
            style={{ borderBottomWidth: 1, borderColor: theme.colors.border, paddingVertical: 16 }}
          >
            <View style={{ flexDirection: 'row', gap: 16, alignItems: 'center' }}>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                  {label}
                </Text>
                <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                  {description}
                </Text>
              </View>
              <Switch
                accessibilityLabel={label}
                disabled={disabled || busy}
                value={draft[key]}
                onValueChange={(value) => {
                  setDraft((current) => ({ ...current, [key]: value }));
                  setMessage(null);
                }}
                trackColor={{ true: theme.colors.aqua, false: theme.colors.border }}
              />
            </View>
          </View>
        ))}
        {disabled ? (
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Reconnect to save changes.
          </Text>
        ) : null}
        {message ? (
          <Text
            accessibilityLiveRegion="polite"
            style={[theme.typography.body, { color: theme.colors.text }]}
          >
            {message}
          </Text>
        ) : null}
        <Button
          label="Save notification rules"
          disabled={disabled}
          loading={busy}
          onPress={async () => {
            setBusy(true);
            try {
              setMessage(await onSave(draft));
            } catch {
              setMessage('Could not save notification rules. Please try again.');
            } finally {
              setBusy(false);
            }
          }}
        />
      </ScrollView>
    </AppScreen>
  );
}
