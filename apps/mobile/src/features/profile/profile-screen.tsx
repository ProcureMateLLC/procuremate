import { VERTICAL_CONFIGS, type UserRole } from '@procuremate/shared-types';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { BrandIllustration } from '../../components/brand/brand-illustration';
import { Card } from '../../components/ui/card';
import type { AiUsage } from '../../lib/api/ai-usage';
import type { ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { EmailChangeForm } from './email-change-form';
import { NameChangeForm } from './name-change-form';
import { AiUsagePanel } from './ai-usage-panel';

type ProfileScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onBack: () => void;
  onOpenAdministration?: (destination: 'team' | 'billing') => void;
  onRetryUsage?: () => void;
  usage: AiUsage | null;
  usageError?: string | null;
  onChangeEmail?: (email: string) => Promise<void>;
  onChangeName?: (name: string) => Promise<string>;
}>;

export function ProfileScreen({
  bootstrap,
  onBack,
  onOpenAdministration,
  onRetryUsage,
  usage,
  usageError = null,
  onChangeEmail,
  onChangeName,
}: ProfileScreenProps) {
  const theme = useAppTheme();
  const displayName = bootstrap.user.displayName?.trim() || fallbackName(bootstrap.user.email);
  const role = roleLabel(bootstrap.role);
  const vertical = VERTICAL_CONFIGS[bootstrap.organization.vertical].displayName;

  return (
    <AppScreen>
      <ScreenHeader title="Profile" onBack={onBack} backLabel="Back to More" />
      <ScrollView contentContainerStyle={{ gap: 20, paddingHorizontal: 22, paddingBottom: 24 }}>
        <BrandIllustration kind="profile" />
        {onChangeName ? (
          <NameChangeForm currentName={bootstrap.user.displayName ?? ''} save={onChangeName} />
        ) : null}
        {onChangeEmail ? (
          <EmailChangeForm currentEmail={bootstrap.user.email} save={onChangeEmail} />
        ) : null}
        <View style={[styles.profileDetails, { borderColor: theme.colors.border }]}>
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            {onChangeName ? 'Role' : displayName}
          </Text>
          <Text style={[theme.typography.body, { color: theme.colors.text }]}>
            {role} · {bootstrap.organization.name}
          </Text>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {vertical}
          </Text>
          {!onChangeEmail ? (
            <Text style={[theme.typography.body, { color: theme.colors.text }]}>
              {bootstrap.user.email}
            </Text>
          ) : null}
        </View>
        <AiUsagePanel usage={usage} error={usageError} onRetry={onRetryUsage} />
        {bootstrap.role !== 'staff' && onOpenAdministration !== undefined ? (
          <View style={styles.group}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              Account administration
            </Text>
            <Card accessibilityLabel="Manage team" onPress={() => onOpenAdministration('team')}>
              <Row title="Manage team" detail="Invite people and update their roles." />
            </Card>
            <Card
              accessibilityLabel="Manage billing"
              onPress={() => onOpenAdministration('billing')}
            >
              <Row title="Manage billing" detail="Review your subscription and payment details." />
            </Card>
          </View>
        ) : null}
      </ScrollView>
    </AppScreen>
  );
}

function Row({ title, detail }: Readonly<{ title: string; detail: string }>) {
  const theme = useAppTheme();
  return (
    <View style={styles.row}>
      <View style={styles.identity}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>{title}</Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>{detail}</Text>
      </View>
      <Text style={[theme.typography.title, { color: theme.colors.aqua }]}>›</Text>
    </View>
  );
}

function fallbackName(email: string): string {
  return email.split('@')[0]?.trim() || 'ProcureMate user';
}
function roleLabel(role: UserRole): string {
  return role === 'owner' ? 'Owner' : role === 'manager' ? 'Manager' : 'Staff';
}

const styles = StyleSheet.create({
  profileDetails: { gap: 4, borderBottomWidth: 1, paddingBottom: 16 },
  group: { gap: 12 },
  identity: { flex: 1, gap: 4 },
  row: { alignItems: 'center', flexDirection: 'row', gap: 12, justifyContent: 'space-between' },
});
