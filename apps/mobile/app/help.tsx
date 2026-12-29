import Constants from 'expo-constants';
import { useRouter } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { Linking } from 'react-native';

import {
  appVersionLabel,
  BUG_REPORT_EMAIL_URL,
  PRIVACY_POLICY_URL,
  SUPPORT_EMAIL_URL,
} from '../src/features/help/copy';
import { HelpScreen } from '../src/features/help/help-screen';
import { TERMS_URL } from '../src/features/settings/settings-screen';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';

/**
 * Reached from More and from Settings. Deliberately not behind the session
 * bootstrap's ready check beyond the stack guard: help has no workspace data
 * and must open even when the workspace does not.
 */
export default function HelpRoute() {
  const router = useRouter();
  return (
    <HelpScreen
      onBack={() => goBackOrReplace(router, '/more')}
      onEmailSupport={() => Linking.openURL(SUPPORT_EMAIL_URL).then(() => undefined)}
      onOpenPrivacyPolicy={() =>
        WebBrowser.openBrowserAsync(PRIVACY_POLICY_URL).then(() => undefined)
      }
      onOpenTerms={() => WebBrowser.openBrowserAsync(TERMS_URL).then(() => undefined)}
      onReportProblem={() => Linking.openURL(BUG_REPORT_EMAIL_URL).then(() => undefined)}
      versionLabel={appVersionLabel(Constants.expoConfig)}
    />
  );
}
