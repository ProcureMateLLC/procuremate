import { StyleSheet, Text, TextInput, View, type TextInputProps } from 'react-native';

import { useAppTheme } from '../../theme/use-app-theme';

type InputProps = Readonly<
  Pick<
    TextInputProps,
    | 'autoCapitalize'
    | 'autoComplete'
    | 'autoCorrect'
    | 'editable'
    | 'keyboardType'
    | 'maxLength'
    | 'onBlur'
    | 'onFocus'
    | 'placeholder'
    | 'secureTextEntry'
    | 'textContentType'
    | 'testID'
    | 'value'
  > & {
    accessibilityLabel?: string;
    error?: string;
    hint?: string;
    label: string;
    onChangeText: (value: string) => void;
  }
>;

export function Input({
  accessibilityLabel,
  error,
  hint,
  label,
  onChangeText,
  ...inputProps
}: InputProps) {
  const theme = useAppTheme();
  const description = error ?? hint;

  return (
    <View style={styles.container}>
      {label === '' ? null : (
        <Text style={[theme.typography.caption, { color: theme.colors.text }]}>{label}</Text>
      )}
      <TextInput
        {...inputProps}
        accessibilityHint={description}
        accessibilityLabel={accessibilityLabel ?? label}
        onChangeText={onChangeText}
        placeholderTextColor={theme.colors.textMuted}
        style={[
          styles.input,
          theme.typography.body,
          {
            backgroundColor: theme.colors.surface,
            borderColor: error === undefined ? theme.colors.border : theme.colors.critical,
            color: theme.colors.text,
          },
        ]}
      />
      {description === undefined ? null : (
        <Text
          accessibilityLiveRegion={error === undefined ? 'none' : 'polite'}
          style={[
            theme.typography.caption,
            { color: error === undefined ? theme.colors.textMuted : theme.colors.critical },
          ]}
        >
          {description}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 6,
  },
  input: {
    borderRadius: 12,
    borderWidth: 1,
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
});
