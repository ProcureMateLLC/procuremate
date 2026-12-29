import { useRouter } from 'expo-router';
import { ScrollView, Text } from 'react-native';
import { AppScreen } from '../src/components/ui/app-screen';
import { MenuRow } from '../src/components/ui/menu-row';
import { ScreenHeader } from '../src/components/ui/screen-header';
import { StatePanel } from '../src/components/ui/state-panel';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';
import { useAppTheme } from '../src/theme/use-app-theme';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';

export default function WorkspaceRoute() {
  const router = useRouter();
  const theme = useAppTheme();
  const { state } = useSessionBootstrap();
  if (
    (state.status !== 'ready' && state.status !== 'offline_cached') ||
    !state.bootstrap.organization
  )
    return null;
  return (
    <AppScreen>
      <ScreenHeader
        title="Suppliers & stock limits"
        onBack={() => goBackOrReplace(router, '/settings')}
        backLabel="Back to Settings"
      />
      <ScrollView contentContainerStyle={{ paddingHorizontal: 22, paddingBottom: 24 }}>
        <Text style={[theme.typography.title, { color: theme.colors.text, marginVertical: 20 }]}>
          {state.bootstrap.organization.name}
        </Text>
        {state.bootstrap.role === 'staff' ? (
          <StatePanel
            title="Manager access required"
            description="Ask a workspace manager to change these settings."
          />
        ) : (
          <>
            <MenuRow
              title="Suppliers"
              detail="Your supplier contacts"
              icon="receiving"
              onPress={() => router.push('/suppliers')}
            />
            <MenuRow
              title="Stock limits"
              detail="Minimum and target counts"
              icon="settings"
              onPress={() => router.push('/stock-limits')}
            />
          </>
        )}
      </ScrollView>
    </AppScreen>
  );
}
