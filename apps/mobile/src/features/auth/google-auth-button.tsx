import { Image, StyleSheet, View } from 'react-native';

import { Button } from '../../components/ui/button';

type GoogleAuthButtonProps = Readonly<{
  disabled: boolean;
  loading: boolean;
  onPress: () => Promise<void>;
}>;

export function GoogleAuthButton({ disabled, loading, onPress }: GoogleAuthButtonProps) {
  return (
    <View style={styles.container}>
      <Image
        accessibilityElementsHidden
        source={require('../../../assets/brand/google.png')}
        style={styles.icon}
      />
      <Button
        disabled={disabled}
        label="Continue with Google"
        loading={loading}
        loadingLabel="Opening Google"
        onPress={onPress}
        variant="secondary"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'relative',
  },
  icon: {
    height: 20,
    left: 18,
    position: 'absolute',
    top: 14,
    width: 20,
    zIndex: 1,
  },
});
