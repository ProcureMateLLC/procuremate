import { useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { useAppTheme } from '../../theme/use-app-theme';

type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'quiet';

type ButtonProps = Readonly<{
  accessibilityHint?: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  label: string;
  loading?: boolean;
  loadingLabel?: string;
  selected?: boolean;
  onPress: () => void | Promise<void>;
  variant?: ButtonVariant;
}>;

const loadingVerbs: Readonly<Record<string, string>> = {
  Buy: 'Buying',
  Create: 'Creating',
  Move: 'Moving',
  Save: 'Saving',
};

function getLoadingLabel(label: string): string {
  const [firstWord, ...remainingWords] = label.split(' ');
  const loadingVerb = firstWord === undefined ? undefined : loadingVerbs[firstWord];

  return loadingVerb === undefined
    ? `Loading ${label}`
    : [loadingVerb, ...remainingWords].join(' ');
}

export function Button({
  accessibilityHint,
  accessibilityLabel,
  disabled = false,
  label,
  loading = false,
  loadingLabel,
  onPress,
  selected,
  variant = 'primary',
}: ButtonProps) {
  const theme = useAppTheme();
  const inFlight = useRef(false);
  const [isPending, setIsPending] = useState(false);
  const isBusy = loading || isPending;
  const isDisabled = disabled || isBusy;
  const announcedLabel = isBusy ? (loadingLabel ?? getLoadingLabel(label)) : label;
  const accessibleLabel = isBusy
    ? (loadingLabel ?? getLoadingLabel(accessibilityLabel ?? label))
    : (accessibilityLabel ?? label);
  const palette = getVariantPalette(variant, theme);

  const handlePress = async (): Promise<void> => {
    if (disabled || loading || inFlight.current) {
      return;
    }

    inFlight.current = true;
    setIsPending(true);

    try {
      await onPress();
    } finally {
      inFlight.current = false;
      setIsPending(false);
    }
  };

  return (
    <Pressable
      accessibilityHint={accessibilityHint}
      accessibilityLabel={accessibleLabel}
      accessibilityRole="button"
      accessibilityState={{ busy: isBusy, disabled: isDisabled, selected }}
      disabled={isDisabled}
      onPress={handlePress}
      style={({ pressed }) => [
        styles.button,
        {
          backgroundColor: palette.backgroundColor,
          borderColor: palette.borderColor,
          opacity: isDisabled ? 0.54 : pressed ? 0.82 : 1,
        },
      ]}
    >
      <View style={styles.content}>
        {isBusy ? <ActivityIndicator color={palette.color} size="small" /> : null}
        <Text style={[theme.typography.bodyStrong, styles.label, { color: palette.color }]}>
          {announcedLabel}
        </Text>
      </View>
    </Pressable>
  );
}

function getVariantPalette(variant: ButtonVariant, theme: ReturnType<typeof useAppTheme>) {
  switch (variant) {
    case 'danger':
      return {
        backgroundColor: theme.colors.critical,
        borderColor: theme.colors.critical,
        color: theme.colors.onCritical,
      };
    case 'quiet':
      return {
        backgroundColor: 'transparent',
        borderColor: 'transparent',
        color: theme.colors.text,
      };
    case 'secondary':
      return {
        backgroundColor: theme.colors.surface,
        borderColor: theme.colors.border,
        color: theme.colors.text,
      };
    case 'primary':
      return {
        backgroundColor: theme.colors.aqua,
        borderColor: theme.colors.aqua,
        color: theme.colors.navy,
      };
  }
}

const styles = StyleSheet.create({
  button: {
    borderRadius: 12,
    borderWidth: 1,
    minHeight: 48,
    justifyContent: 'center',
    paddingHorizontal: 18,
    paddingVertical: 10,
  },
  content: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'center',
  },
  label: {
    flexShrink: 1,
    textAlign: 'center',
  },
});
