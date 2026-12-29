import type { UserRole } from '@procuremate/shared-types';
import { useState, type PropsWithChildren } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { MenuRow } from '../../components/ui/menu-row';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { StatePanel } from '../../components/ui/state-panel';
import { useAppPreferences } from '../../lib/preferences/preferences-provider';
import type { AppPreferences } from '../../lib/preferences/store';
import { useAppTheme } from '../../theme/use-app-theme';
import { AccountIdentity, type AccountIdentityData } from '../../components/ui/account-identity';
import type { Billing } from '../../lib/api/billing';
import { BillingSummary } from './billing-summary';

export const TERMS_URL = 'https://www.procuremateai.com/terms';
export const PRIVACY_URL = 'https://www.procuremateai.com/privacy';

export function SettingsScreen({
  dataSource,
  identity,
  billing,
  billingStale = false,
  onOpenBilling,
  onOpenProfile,
  onOpenUsage,
  onOpenTeam,
  lastSyncAt,
  onBack,
  onClearCache,
  onOpenHelp,
  onDeleteAccount,
  onOpenLegal,
  onOpenWorkspace,
  onOpenNotificationRules,
  onSignOut,
  role,
}: Readonly<{
  dataSource: 'live' | 'offline_copy';
  identity?: AccountIdentityData;
  billing?: Billing;
  billingStale?: boolean;
  onOpenBilling?: () => void;
  onOpenProfile?: () => void;
  onOpenUsage?: () => void;
  onOpenTeam?: () => void;
  lastSyncAt: string;
  onBack: () => void;
  onClearCache: () => Promise<void>;
  onOpenHelp?: () => void;
  onDeleteAccount?: () => void;
  onOpenLegal: (url: typeof TERMS_URL | typeof PRIVACY_URL) => Promise<void>;
  onOpenWorkspace?: () => void;
  onOpenNotificationRules?: () => void;
  onSignOut: () => Promise<void>;
  role: UserRole;
}>) {
  const theme = useAppTheme();
  const { preferences, update } = useAppPreferences();
  const [feedback, setFeedback] = useAsyncFeedback();
  const [section, setSection] = useState<'appearance' | 'data' | 'privacy' | null>(null);
  const apply = (patch: Partial<AppPreferences>) =>
    setFeedback('Saving setting', () => update(patch), 'Setting applied');

  return (
    <AppScreen>
      <ScreenHeader title="Settings" onBack={onBack} backLabel="Back to More" />
      <ScrollView contentContainerStyle={{ gap: 12, paddingHorizontal: 22, paddingBottom: 24 }}>
        {identity ? <AccountIdentity identity={identity} /> : null}
        {role !== 'staff' && onOpenBilling ? (
          <BillingSummary data={billing} stale={billingStale} onPress={onOpenBilling} />
        ) : null}
        <SectionLabel title="Your account" />
        {onOpenProfile ? (
          <MenuRow
            title="Profile"
            detail="Name, email and role"
            icon="profile"
            onPress={onOpenProfile}
          />
        ) : null}
        <SectionLabel title="Workspace" />
        {onOpenUsage ? (
          <MenuRow
            title="AI usage"
            detail="Monthly credit and usage"
            icon="reports"
            onPress={onOpenUsage}
          />
        ) : null}
        {role !== 'staff' && onOpenTeam ? (
          <MenuRow
            title="Team"
            detail="People, invitations and roles"
            icon="team"
            onPress={onOpenTeam}
          />
        ) : null}
        {role !== 'staff' && onOpenWorkspace ? (
          <MenuRow
            title="Suppliers & stock limits"
            detail="Supplier contacts and target counts"
            icon="receiving"
            onPress={onOpenWorkspace}
          />
        ) : null}
        {role !== 'staff' && onOpenNotificationRules ? (
          <MenuRow
            title="Notification rules"
            detail="Choose what you hear about"
            icon="bell"
            onPress={onOpenNotificationRules}
          />
        ) : null}
        <SectionLabel title="This phone" />
        <MenuRow
          title="Appearance"
          detail={
            preferences.colorMode === 'system'
              ? 'System'
              : preferences.colorMode === 'dark'
                ? 'Dark'
                : 'Light'
          }
          icon="settings"
          expanded={section === 'appearance'}
          onPress={() => setSection(section === 'appearance' ? null : 'appearance')}
        />
        {section === 'appearance' ? (
          <SettingsGroup title="Appearance">
            <ChoiceRow
              label="Theme"
              options={[
                ['light', 'Light'],
                ['system', 'System'],
                ['dark', 'Dark'],
              ]}
              selected={preferences.colorMode}
              onSelect={(colorMode) => apply({ colorMode })}
            />
            <ChoiceRow
              label="Text size"
              options={[
                ['default', 'Default'],
                ['large', 'Large'],
                ['extra_large', 'Extra large'],
              ]}
              selected={preferences.textSize}
              onSelect={(textSize) => apply({ textSize })}
            />
            <ToggleRow
              enabled={preferences.reduceMotion}
              label="Reduce motion"
              onPress={() => apply({ reduceMotion: !preferences.reduceMotion })}
            />
          </SettingsGroup>
        ) : null}
        {feedback !== null ? (
          <StatePanel
            announce
            description={feedback.message}
            title={feedback.title}
            tone={feedback.tone}
          />
        ) : null}
        <MenuRow
          title="Downloaded data"
          icon="download"
          detail={dataSource === 'live' ? 'Live workspace data' : 'Offline copy'}
          expanded={section === 'data'}
          onPress={() => setSection(section === 'data' ? null : 'data')}
        />
        {section === 'data' ? (
          <SettingsGroup title="Local data">
            <StatusRow
              label="Workspace source"
              value={dataSource === 'live' ? 'Live workspace data' : 'Offline copy'}
            />
            <StatusRow label="Last workspace sync" value={formatSync(lastSyncAt)} />
            {/*
            Truthful since the durable queues shipped: shelf photos and invoice
            files ARE kept in app-private storage until they upload. The old
            row said "Not stored on this device", which stopped being true the
            day the offline capture queue landed.
          */}
            <StatusRow
              label="Capture drafts"
              value="Kept on this device until they upload; removed at sign-out"
            />
            <Button
              label="Clear downloaded data"
              onPress={() =>
                setFeedback('Clearing downloaded data', onClearCache, 'Downloaded data cleared')
              }
              variant="secondary"
            />
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              Clears this workspace&apos;s local snapshots. Captures waiting to upload stay until
              they send or you sign out.
            </Text>
          </SettingsGroup>
        ) : null}
        <SectionLabel title="Help & account" />
        <MenuRow
          title="Privacy and legal"
          detail="Your data, terms and policies"
          icon="help"
          expanded={section === 'privacy'}
          onPress={() => setSection(section === 'privacy' ? null : 'privacy')}
        />
        {section === 'privacy' ? (
          <SettingsGroup title="Privacy and legal">
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {
                "Shelf photos and invoices you capture are sent to ProcureMate's hosted vision service to be read. Clearing downloaded data removes this workspace's local snapshots; it does not delete server records."
              }
            </Text>
            <LegalRow
              label="Privacy Policy"
              onPress={() =>
                void setFeedback(
                  'Opening Privacy Policy',
                  () => onOpenLegal(PRIVACY_URL),
                  'Returned from Privacy Policy',
                )
              }
            />
            <LegalRow
              label="Terms of Service"
              onPress={() =>
                void setFeedback(
                  'Opening Terms of Service',
                  () => onOpenLegal(TERMS_URL),
                  'Returned from Terms of Service',
                )
              }
            />
            {onOpenHelp === undefined ? null : (
              <Pressable
                accessibilityLabel="Help & privacy. How ProcureMate works and what leaves this phone"
                accessibilityRole="button"
                onPress={onOpenHelp}
                style={styles.status}
              >
                <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                  Help & privacy
                </Text>
                <Text style={[theme.typography.title, { color: theme.colors.aqua }]}>›</Text>
              </Pressable>
            )}
          </SettingsGroup>
        ) : null}
        <View style={[styles.signOut, { borderColor: theme.colors.border }]}>
          <Button
            label="Sign out"
            onPress={() => setFeedback('Signing out', onSignOut, 'Signed out')}
            variant="secondary"
          />
          {onDeleteAccount ? (
            <MenuRow
              title="Account deletion"
              detail="Request or cancel deletion"
              icon="help"
              onPress={onDeleteAccount}
            />
          ) : null}
        </View>
      </ScrollView>
    </AppScreen>
  );
}

function SectionLabel({ title }: Readonly<{ title: string }>) {
  const theme = useAppTheme();
  return (
    <Text style={[theme.typography.caption, { color: theme.colors.textMuted, marginTop: 16 }]}>
      {title}
    </Text>
  );
}

function SettingsGroup({ children, title }: PropsWithChildren<{ title: string }>) {
  const theme = useAppTheme();
  return (
    <View style={styles.group}>
      <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>{title}</Text>
      <Card>
        <View style={styles.group}>{children}</View>
      </Card>
    </View>
  );
}
function StatusRow({ label, value }: { label: string; value: string }) {
  const theme = useAppTheme();
  return (
    <View style={styles.status}>
      <Text style={[theme.typography.body, { color: theme.colors.text }]}>{label}</Text>
      <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>{value}</Text>
    </View>
  );
}
function LegalRow({ label, onPress }: { label: string; onPress: () => void }) {
  const theme = useAppTheme();
  return (
    <Pressable accessibilityRole="link" onPress={onPress} style={styles.touch}>
      <Text style={[theme.typography.bodyStrong, { color: theme.colors.review }]}>{label}</Text>
    </Pressable>
  );
}
function ToggleRow({
  enabled,
  label,
  onPress,
}: {
  enabled: boolean;
  label: string;
  onPress: () => void;
}) {
  const theme = useAppTheme();
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: enabled }}
      onPress={onPress}
      style={styles.status}
    >
      <Text style={[theme.typography.body, { color: theme.colors.text }]}>{label}</Text>
      <Text
        style={[
          theme.typography.bodyStrong,
          { color: enabled ? theme.colors.healthy : theme.colors.textMuted },
        ]}
      >
        {enabled ? 'On' : 'Off'}
      </Text>
    </Pressable>
  );
}
function ChoiceRow<T extends string>({
  label,
  onSelect,
  options,
  selected,
}: {
  label: string;
  onSelect: (value: T) => void;
  options: readonly (readonly [T, string])[];
  selected: T;
}) {
  const theme = useAppTheme();
  return (
    <View style={styles.group}>
      <Text style={[theme.typography.body, { color: theme.colors.text }]}>{label}</Text>
      <View style={styles.choices}>
        {options.map(([value, text]) => (
          <Pressable
            accessibilityRole="radio"
            accessibilityState={{ checked: value === selected }}
            key={value}
            onPress={() => onSelect(value)}
            style={[
              styles.choice,
              {
                backgroundColor:
                  value === selected ? theme.colors.aquaSoft : theme.colors.surfaceMuted,
                borderColor: value === selected ? theme.colors.aqua : theme.colors.border,
                borderRadius: theme.radii.md,
              },
            ]}
          >
            <Text style={[theme.typography.caption, { color: theme.colors.text }]}>{text}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

type Feedback = { message: string; title: string; tone: 'empty' | 'error' | 'success' };
function useAsyncFeedback(): [
  Feedback | null,
  (pending: string, action: () => Promise<void>, success: string) => Promise<void>,
] {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  return [
    feedback,
    async (pending, action, success) => {
      setFeedback({ message: 'Please wait.', title: pending, tone: 'empty' });
      try {
        await action();
        setFeedback({ message: success, title: 'Done', tone: 'success' });
      } catch (error) {
        setFeedback({
          message: error instanceof Error ? error.message : 'Please try again.',
          title: 'That did not work',
          tone: 'error',
        });
      }
    },
  ];
}
function formatSync(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? 'Unavailable' : parsed.toLocaleString();
}
const styles = StyleSheet.create({
  choice: { borderWidth: 1, minHeight: 44, paddingHorizontal: 12, paddingVertical: 12 },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  group: { gap: 12 },
  signOut: { borderTopWidth: 1, gap: 12, paddingTop: 24 },
  status: {
    alignItems: 'flex-start',
    gap: 6,
    paddingVertical: 8,
    minHeight: 44,
  },
  touch: { justifyContent: 'center', minHeight: 44 },
});
