import * as WebBrowser from 'expo-web-browser';
import { Pressable, Text, View } from 'react-native';

import { useAppTheme } from '../../theme/use-app-theme';
import { authStyles } from './auth-styles';

const termsUrl = 'https://www.procuremateai.com/terms';
const privacyUrl = 'https://www.procuremateai.com/privacy';

type TermsAcceptanceProps = Readonly<{
  accepted: boolean;
  disabled: boolean;
  onChange: (accepted: boolean) => void;
}>;

export function TermsAcceptance({ accepted, disabled, onChange }: TermsAcceptanceProps) {
  const theme = useAppTheme();
  return (
    <View style={authStyles.terms}>
      <Pressable
        accessibilityLabel="Accept Terms and Privacy Policy"
        accessibilityRole="checkbox"
        accessibilityState={{ checked: accepted, disabled }}
        disabled={disabled}
        onPress={() => onChange(!accepted)}
        style={authStyles.checkboxTarget}
      >
        <View
          style={[
            authStyles.checkbox,
            {
              backgroundColor: accepted ? theme.colors.aqua : theme.colors.surface,
              borderColor: theme.colors.navy,
            },
          ]}
        >
          <Text style={[authStyles.checkboxMark, { color: theme.colors.navy }]}>
            {accepted ? '✓' : ''}
          </Text>
        </View>
      </Pressable>
      <View style={authStyles.termsCopy}>
        <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
          I agree to the{' '}
        </Text>
        <Pressable
          accessibilityLabel="Terms of Service"
          accessibilityRole="link"
          onPress={() => void WebBrowser.openBrowserAsync(termsUrl)}
          style={authStyles.legalLink}
        >
          <Text style={[theme.typography.caption, { color: theme.colors.review }]}>
            Terms of Service
          </Text>
        </Pressable>
        <Text style={[theme.typography.caption, { color: theme.colors.text }]}> and </Text>
        <Pressable
          accessibilityLabel="Privacy Policy"
          accessibilityRole="link"
          onPress={() => void WebBrowser.openBrowserAsync(privacyUrl)}
          style={authStyles.legalLink}
        >
          <Text style={[theme.typography.caption, { color: theme.colors.review }]}>
            Privacy Policy
          </Text>
        </Pressable>
        <Text style={[theme.typography.caption, { color: theme.colors.text }]}>.</Text>
      </View>
    </View>
  );
}
