import * as AppleAuthentication from 'expo-apple-authentication';
import { useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

import { useAppTheme } from '../../theme/use-app-theme';

export function AppleAuthButton({
  disabled,
  loading,
  onPress,
}: Readonly<{
  disabled: boolean;
  loading: boolean;
  onPress: () => Promise<void>;
}>) {
  const theme = useAppTheme();
  const [available, setAvailable] = useState(false);
  const pressing = useRef(false);
  useEffect(() => {
    let mounted = true;
    if (Platform.OS === 'ios') {
      void (async () => {
        try {
          const supported = await AppleAuthentication.isAvailableAsync();
          if (mounted) setAvailable(supported === true);
        } catch {
          // Email and Google remain available if the native service is unavailable.
        }
      })();
    }
    return () => {
      mounted = false;
    };
  }, []);

  if (!available) return null;
  const press = async () => {
    if (disabled || loading || pressing.current) return;
    pressing.current = true;
    try {
      await onPress();
    } finally {
      pressing.current = false;
    }
  };
  return (
    <View pointerEvents={disabled || loading ? 'none' : 'auto'}>
      <AppleAuthentication.AppleAuthenticationButton
        accessibilityLabel="Continue with Apple"
        accessibilityState={{ disabled: disabled || loading, busy: loading }}
        buttonStyle={
          theme.colorScheme === 'dark'
            ? AppleAuthentication.AppleAuthenticationButtonStyle.WHITE
            : AppleAuthentication.AppleAuthenticationButtonStyle.BLACK
        }
        buttonType={AppleAuthentication.AppleAuthenticationButtonType.CONTINUE}
        cornerRadius={12}
        onPress={() => {
          void press();
        }}
        style={styles.button}
      />
    </View>
  );
}

const styles = StyleSheet.create({ button: { height: 48, width: '100%' } });
