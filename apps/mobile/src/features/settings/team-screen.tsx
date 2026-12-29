import { useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { z } from 'zod';
import { ScreenHeader } from '../../components/ui/screen-header';
import { MenuRow } from '../../components/ui/menu-row';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import type { Team, TeamRole } from '../../lib/api/team';
import { useAppTheme } from '../../theme/use-app-theme';

export function TeamScreen({
  data,
  currentUserId,
  busy,
  message,
  onBack,
  onInvite,
  onChangeRole,
  onRemove,
  onRevoke,
}: Readonly<{
  data: Team;
  currentUserId: string;
  busy: boolean;
  message: string | null;
  onBack: () => void;
  onInvite: (email: string, role: 'manager' | 'staff') => Promise<boolean>;
  onChangeRole: (id: string, role: TeamRole) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
  onRevoke: (token: string) => Promise<void>;
}>) {
  const theme = useAppTheme();
  const [editor, setEditor] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'manager' | 'staff'>('staff');
  const validEmail = z.string().email().safeParse(email.trim()).success;
  return (
    <AppScreen>
      <ScreenHeader
        title={editor === 'invite' ? 'Invite a teammate' : editor ? 'Teammate details' : 'Team'}
        onBack={editor ? () => setEditor(null) : onBack}
        backLabel={editor ? 'Back to Team' : 'Back to Settings'}
      />
      <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
        {message ? <StatePanel announce title="Team update" description={message} /> : null}
        {editor === 'invite' ? (
          <View style={{ gap: 16 }}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              Invite a teammate
            </Text>
            <Input
              label="Email"
              autoCapitalize="none"
              keyboardType="email-address"
              autoComplete="email"
              value={email}
              onChangeText={setEmail}
            />
            <View style={styles.row}>
              {(['staff', 'manager'] as const).map((option) => (
                <Button
                  key={option}
                  label={option === 'staff' ? 'Staff' : 'Manager'}
                  selected={role === option}
                  variant={role === option ? 'primary' : 'secondary'}
                  disabled={busy}
                  onPress={() => setRole(option)}
                />
              ))}
            </View>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              Staff can view stock and do counts. Managers can manage the workspace and team.
            </Text>
            <Button
              label="Send invitation"
              disabled={busy || !validEmail}
              onPress={async () => {
                if (await onInvite(email.trim(), role)) {
                  setEmail('');
                  setEditor(null);
                }
              }}
            />
          </View>
        ) : null}
        {data.members.map((member) =>
          editor === null ? (
            <MenuRow
              key={member.id}
              title={`${member.name || member.email}${member.id === currentUserId ? ' (you)' : ''}`}
              detail={`${member.role} \u00b7 ${member.email}`}
              icon="profile"
              onPress={() => setEditor(member.id)}
            />
          ) : editor === member.id ? (
            <View key={member.id} style={{ gap: 16 }}>
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                {member.name || member.email}
                {member.id === currentUserId ? ' (you)' : ''}
              </Text>
              {member.name ? (
                <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                  {member.email}
                </Text>
              ) : null}
              <View style={styles.row}>
                {(['owner', 'manager', 'staff'] as const).map((option) => (
                  <Button
                    key={option}
                    label={
                      option === 'owner' ? 'Owner' : option === 'manager' ? 'Manager' : 'Staff'
                    }
                    accessibilityLabel={`Set ${member.email} to ${option}`}
                    selected={member.role === option}
                    variant={member.role === option ? 'primary' : 'secondary'}
                    disabled={
                      busy ||
                      member.role === option ||
                      (member.id === currentUserId && option === 'staff')
                    }
                    onPress={() => onChangeRole(member.id, option)}
                  />
                ))}
              </View>
              {member.id !== currentUserId ? (
                <Button
                  label="Remove access"
                  accessibilityLabel={`Remove access for ${member.email}`}
                  variant="quiet"
                  disabled={busy}
                  onPress={() =>
                    Alert.alert(
                      'Remove access?',
                      `${member.email} will no longer have access to this workspace.`,
                      [
                        { text: 'Cancel', style: 'cancel' },
                        {
                          text: 'Remove access',
                          style: 'destructive',
                          onPress: () => {
                            void onRemove(member.id);
                          },
                        },
                      ],
                    )
                  }
                />
              ) : null}
            </View>
          ) : null,
        )}
        {editor === null ? (
          <Button label="Invite someone" onPress={() => setEditor('invite')} />
        ) : null}
        {editor === null ? (
          <>
            <Text
              accessibilityRole="header"
              style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
            >
              Pending invitations
            </Text>
            {data.invitations.length === 0 ? (
              <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                No invitations waiting for a response.
              </Text>
            ) : (
              data.invitations.map((invite) => (
                <Card key={invite.id}>
                  <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                    {invite.email}
                  </Text>
                  <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                    {invite.role} · Expires {new Date(invite.expiresAt).toLocaleDateString()}
                  </Text>
                  <Button
                    label="Revoke invitation"
                    accessibilityLabel={`Revoke invitation for ${invite.email}`}
                    disabled={busy}
                    variant="secondary"
                    onPress={() => onRevoke(invite.token)}
                  />
                </Card>
              ))
            )}
          </>
        ) : null}
      </ScrollView>
    </AppScreen>
  );
}

const styles = StyleSheet.create({
  page: { paddingHorizontal: 22, paddingBottom: 24, gap: 16 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
});
