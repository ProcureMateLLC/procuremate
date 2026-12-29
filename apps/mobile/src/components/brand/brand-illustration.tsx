import { useEffect, useState } from 'react';
import { Animated } from 'react-native';
import { useAppTheme } from '../../theme/use-app-theme';

const illustrations = {
  sign_in: require('../../../assets/brand/auth-signin.png'),
  sign_up: require('../../../assets/brand/auth-signup.png'),
  recovery: require('../../../assets/brand/auth-recovery.png'),
  reset_password: require('../../../assets/brand/reset-password.png'),
  callback: require('../../../assets/brand/auth-callback.png'),
  profile: require('../../../assets/brand/profile.png'),
  help: require('../../../assets/brand/help.png'),
  items: require('../../../assets/brand/onboard-items.png'),
};

export function BrandIllustration({
  kind,
  size = 180,
}: Readonly<{ kind: keyof typeof illustrations; size?: number }>) {
  const theme = useAppTheme();
  const [opacity] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (theme.reducedMotion) return;
    const entry = Animated.timing(opacity, {
      toValue: 1,
      duration: 350,
      useNativeDriver: true,
      isInteraction: false,
    });
    entry.start();
    return () => entry.stop();
  }, [opacity, theme.reducedMotion]);
  return (
    <Animated.Image
      accessible={false}
      source={illustrations[kind]}
      resizeMode="contain"
      style={{
        width: size,
        height: (size * 200) / 224,
        maxWidth: '100%',
        alignSelf: 'center',
        opacity: theme.reducedMotion ? 1 : opacity,
      }}
    />
  );
}
