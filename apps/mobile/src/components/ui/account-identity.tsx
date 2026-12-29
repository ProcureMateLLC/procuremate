import { Text, View } from 'react-native';
import type { ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';

export type AccountIdentityData = Pick<ReadyMobileBootstrap, 'user' | 'organization' | 'role'>;

export function AccountIdentity({ identity }: Readonly<{ identity: AccountIdentityData }>) {
  const theme = useAppTheme();
  const name = identity.user.displayName?.trim() || identity.user.email;
  const role =
    identity.role === 'owner' ? 'Owner' : identity.role === 'manager' ? 'Manager' : 'Staff';
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 20 }}>
      <View
        accessible={false}
        style={{
          width: 46,
          height: 46,
          borderRadius: 23,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: theme.colors.aquaSoft,
        }}
      >
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {name.slice(0, 1).toUpperCase()}
        </Text>
      </View>
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>{name}</Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {identity.organization.name} · {role}
        </Text>
      </View>
    </View>
  );
}
