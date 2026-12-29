import * as WebBrowser from 'expo-web-browser';
import { useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { StatePanel } from '../../components/ui/state-panel';
import { useAppTheme } from '../../theme/use-app-theme';

export function UpgradeRequiredPanel({ onRetry }: Readonly<{ onRetry: () => void }>) {
  const theme = useAppTheme();
  const [browserFailed, setBrowserFailed] = useState(false);
  const store = Platform.OS === 'ios' ? 'TestFlight or the App Store' : 'Google Play';

  const openWebApp = async () => {
    setBrowserFailed(false);
    try {
      await WebBrowser.openBrowserAsync('https://www.procuremateai.com/dashboard');
    } catch {
      setBrowserFailed(true);
    }
  };

  return (
    <View style={styles.panel}>
      <StatePanel
        description={`Install the latest ProcureMate update from ${store}, then reopen the app. You can keep working in your browser while you update.`}
        title="Update ProcureMate to continue"
      />
      <Button label="Use web app" onPress={openWebApp} />
      <Button label="Try again" onPress={onRetry} variant="secondary" />
      {browserFailed ? (
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole="alert"
          style={[theme.typography.body, { color: theme.colors.critical }]}
        >
          The browser could not open. Open www.procuremateai.com in your browser to continue.
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { gap: 12 },
});
