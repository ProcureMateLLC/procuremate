import { ScrollView } from 'react-native';
import { AppScreen } from '../../components/ui/app-screen';
import { ScreenHeader } from '../../components/ui/screen-header';
import { MenuRow } from '../../components/ui/menu-row';
import { AccountIdentity, type AccountIdentityData } from '../../components/ui/account-identity';

type MoreScreenProps = Readonly<{
  displayName?: string;
  identity?: AccountIdentityData;
  onBillingPress?: () => void;
  notificationUnreadCount?: number;
  onHelpPress?: () => void;
  onNotificationsPress: () => void;
  onProfilePress?: () => void;
  onSettingsPress?: () => void;
  onActivityPress?: () => void;
}>;

export function MoreScreen({
  displayName,
  identity,
  onBillingPress,
  notificationUnreadCount = 0,
  onHelpPress,
  onNotificationsPress,
  onProfilePress,
  onSettingsPress,
  onActivityPress,
}: MoreScreenProps) {
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScreenHeader title="More" />
      <ScrollView contentContainerStyle={{ paddingHorizontal: 22, paddingBottom: 24 }}>
        {identity ? <AccountIdentity identity={identity} /> : null}
        {onProfilePress ? (
          <MenuRow
            title="Profile"
            detail={displayName ?? 'Your account and workspace.'}
            icon="profile"
            onPress={onProfilePress}
          />
        ) : null}
        {onBillingPress ? (
          <MenuRow
            title="Billing & plan"
            detail="Plan and payment details"
            icon="billing"
            onPress={onBillingPress}
          />
        ) : null}
        {onSettingsPress ? (
          <MenuRow
            title="Settings"
            detail="Preferences and workspace"
            icon="settings"
            onPress={onSettingsPress}
          />
        ) : null}
        <MenuRow
          title="Notifications"
          detail={
            notificationUnreadCount === 0
              ? "You're all caught up."
              : `${notificationUnreadCount} unread ${notificationUnreadCount === 1 ? 'notification' : 'notifications'} need your attention.`
          }
          icon="bell"
          onPress={onNotificationsPress}
        />
        {onActivityPress ? (
          <MenuRow
            title="Activity"
            detail="What changed in your workspace"
            icon="timeline"
            onPress={onActivityPress}
          />
        ) : null}
        {onHelpPress ? (
          <MenuRow
            title="Help & privacy"
            detail="Get help or read our policies"
            icon="help"
            onPress={onHelpPress}
          />
        ) : null}
      </ScrollView>
    </AppScreen>
  );
}
