import { useState, type PropsWithChildren } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { MenuRow } from '../../components/ui/menu-row';
import { AppScreen } from '../../components/ui/app-screen';
import { BrandIllustration } from '../../components/brand/brand-illustration';
import { Card } from '../../components/ui/card';
import { StatePanel } from '../../components/ui/state-panel';
import { useAppTheme } from '../../theme/use-app-theme';
import { HOW_IT_WORKS_STEPS, PRIVACY_POSTURE_BULLETS, SUPPORT_EMAIL_ADDRESS } from './copy';

/** A next step, not a diagnosis: the address is right there for any other device. */
export const MAIL_FALLBACK = `Mail could not open on this phone. Write to ${SUPPORT_EMAIL_ADDRESS} from any device.`;

/**
 * Help & privacy: how the app works in three steps, the privacy posture in
 * the web page's own counsel-reviewed words, the app version for a support
 * conversation, and two ways to reach us. No server, nothing to load — this
 * is the one screen that must open no matter what else is wrong.
 */
export function HelpScreen({
  onBack,
  onEmailSupport,
  onOpenPrivacyPolicy,
  onOpenTerms,
  onReportProblem,
  versionLabel,
}: Readonly<{
  onBack: () => void;
  onEmailSupport: () => Promise<void>;
  onOpenPrivacyPolicy: () => Promise<void>;
  onOpenTerms?: () => Promise<void>;
  onReportProblem: () => Promise<void>;
  versionLabel: string;
}>) {
  const theme = useAppTheme();
  const [expanded, setExpanded] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Opening Mail or the browser can fail (no mail account, a locked-down
  // device); the failure is said on screen instead of vanishing. The OS's own
  // message ("Unable to open URL: mailto:…", an Android intent dump) is never
  // shown — it names no next step — so the caller's plain words stand in.
  const attempt = (action: () => Promise<void>, fallback: string) => {
    setFailure(null);
    void action().catch((error: unknown) => {
      console.warn('help action failed', error);
      setFailure(fallback);
    });
  };

  return (
    <AppScreen>
      <ScreenHeader title="Help & privacy" onBack={onBack} />
      <ScrollView contentContainerStyle={{ gap: 12, paddingHorizontal: 22, paddingBottom: 24 }}>
        <BrandIllustration kind="help" />
        <Text
          accessibilityRole="header"
          style={[theme.typography.title, { color: theme.colors.text }]}
        >
          How can we help?
        </Text>
        <MenuRow
          title="Getting started"
          detail="Cameras, rooms and your first scan"
          icon="cameras"
          expanded={expanded}
          onPress={() => setExpanded(!expanded)}
        />
        {expanded ? (
          <>
            <HelpGroup title="How ProcureMate works">
              {HOW_IT_WORKS_STEPS.map((step, index) => (
                <View
                  accessibilityLabel={`Step ${index + 1}. ${step.title}. ${step.detail}`}
                  accessible
                  key={step.title}
                  style={styles.step}
                >
                  <Text
                    style={[
                      theme.typography.bodyStrong,
                      styles.stepNumber,
                      {
                        backgroundColor: theme.colors.aquaSoft,
                        borderRadius: theme.radii.md,
                        color: theme.colors.text,
                      },
                    ]}
                  >
                    {index + 1}
                  </Text>
                  <View style={styles.stepCopy}>
                    <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                      {step.title}
                    </Text>
                    <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                      {step.detail}
                    </Text>
                  </View>
                </View>
              ))}
            </HelpGroup>
            <HelpGroup title="Privacy posture">
              {PRIVACY_POSTURE_BULLETS.map((bullet) => (
                <View accessibilityLabel={bullet} accessible key={bullet} style={styles.bullet}>
                  <Text
                    accessibilityElementsHidden
                    style={[theme.typography.body, { color: theme.colors.aqua }]}
                  >
                    •
                  </Text>
                  <Text
                    style={[theme.typography.body, styles.bulletCopy, { color: theme.colors.text }]}
                  >
                    {bullet}
                  </Text>
                </View>
              ))}
            </HelpGroup>
          </>
        ) : null}
        <MenuRow
          title="Contact support"
          detail={SUPPORT_EMAIL_ADDRESS}
          icon="help"
          onPress={() => attempt(onEmailSupport, MAIL_FALLBACK)}
        />
        <MenuRow
          title="Privacy policy"
          detail="How your information is used"
          icon="help"
          onPress={() =>
            attempt(onOpenPrivacyPolicy, 'The privacy policy could not open on this phone.')
          }
        />
        {onOpenTerms ? (
          <MenuRow
            title="Terms of service"
            icon="requests"
            onPress={() =>
              attempt(onOpenTerms, 'The terms of service could not open on this phone.')
            }
          />
        ) : null}
        <MenuRow title="Report a problem" onPress={() => attempt(onReportProblem, MAIL_FALLBACK)} />
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {versionLabel}
        </Text>
        {failure === null ? null : (
          <StatePanel announce description={failure} title="That did not open" tone="error" />
        )}
      </ScrollView>
    </AppScreen>
  );
}

function HelpGroup({ children, title }: PropsWithChildren<{ title: string }>) {
  const theme = useAppTheme();
  return (
    <View style={styles.group}>
      <Text
        accessibilityRole="header"
        style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
      >
        {title}
      </Text>
      <Card>
        <View style={styles.group}>{children}</View>
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  bullet: { flexDirection: 'row', gap: 8 },
  bulletCopy: { flex: 1 },
  group: { gap: 12 },
  step: { alignItems: 'flex-start', flexDirection: 'row', gap: 12 },
  stepCopy: { flex: 1, gap: 4 },
  stepNumber: {
    minWidth: 28,
    overflow: 'hidden',
    paddingHorizontal: 8,
    paddingVertical: 4,
    textAlign: 'center',
  },
});
