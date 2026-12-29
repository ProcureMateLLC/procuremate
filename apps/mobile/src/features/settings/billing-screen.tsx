import { useRef, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import type { Billing } from '../../lib/api/billing';
import { useAppTheme } from '../../theme/use-app-theme';
import { AccountIdentity, type AccountIdentityData } from '../../components/ui/account-identity';
import { billingPlanLabel, billingStatusLabels } from './billing-presentation';

export function BillingScreen({
  data,
  identity,
  online,
  stale = false,
  onBack,
  onManage,
  onReviewPlan,
  onRefresh,
}: Readonly<{
  data: Billing;
  identity?: AccountIdentityData;
  online: boolean;
  stale?: boolean;
  onBack: () => void;
  onManage: (kind: 'portal' | 'checkout') => Promise<string>;
  onReviewPlan?: () => Promise<string>;
  onRefresh: () => Promise<void>;
}>) {
  const theme = useAppTheme();
  const [acceptedTerms, setAcceptedTerms] = useState<string | null>(null);
  const termsKey = JSON.stringify([data.details, data.terms]);
  const accepted = acceptedTerms === termsKey;
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const checkout = data.action.kind === 'checkout';
  const planChangeAllowed = data.details?.planChangeAllowed ?? data.status !== 'past_due';
  const portalAvailable = data.details?.portalAvailable ?? true;
  const paymentBlocked = checkout ? !accepted || !data.details : !portalAvailable;
  async function run(action: () => Promise<string | void>) {
    if (inFlight.current || !online) return;
    inFlight.current = true;
    setBusy(true);
    try {
      setMessage((await action()) ?? null);
    } catch {
      setMessage('Could not complete this request. Please try again.');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return (
    <AppScreen>
      <ScreenHeader title="Billing & plan" onBack={onBack} backLabel="Back" />
      <ScrollView contentContainerStyle={{ paddingHorizontal: 22, paddingBottom: 24, gap: 20 }}>
        {identity ? <AccountIdentity identity={identity} /> : null}
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {billingStatusLabels[data.status]}
        </Text>
        <Text style={[theme.typography.title, { color: theme.colors.text }]}>
          {billingPlanLabel(data)}
        </Text>
        <Card tone="navy">
          <View style={{ gap: 12 }}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.onNavy }]}>
              {data.details?.planName ?? 'Workspace subscription'}
            </Text>
            <Text style={[theme.typography.display, { color: theme.colors.onNavy }]}>
              ${data.monthlyUsd.toLocaleString('en-US')}/month
            </Text>
            <Text style={[theme.typography.caption, { color: theme.colors.onNavy }]}>
              {data.locationCount} {data.locationCount === 1 ? 'location' : 'locations'} · Current
              plan before taxes or adjustments
            </Text>
            {data.details ? (
              <Text style={[theme.typography.body, { color: theme.colors.onNavy }]}>
                {data.details.includedCameras}{' '}
                {data.details.includedCameras === 1 ? 'camera' : 'cameras'} included ·{' '}
                {data.details.extraCameras} additional
              </Text>
            ) : null}
            {data.status === 'trialing' && data.trialEndsAt ? (
              <Text style={[theme.typography.body, { color: theme.colors.onNavy }]}>
                Trial ends {data.trialEndsAt}
              </Text>
            ) : null}
            <Text style={[theme.typography.body, { color: theme.colors.onNavy }]}>
              {data.hasPaymentMethod ? 'Payment method on file' : 'No payment method on file'}
            </Text>
          </View>
        </Card>
        {checkout ? (
          <Card>
            {data.terms.map((term) => (
              <Text key={term.label} style={[theme.typography.body, { color: theme.colors.text }]}>
                <Text style={theme.typography.bodyStrong}>{term.label}: </Text>
                {term.detail}
              </Text>
            ))}
            <Pressable
              accessibilityRole="checkbox"
              accessibilityLabel="Agree to automatic monthly renewal"
              accessibilityState={{ checked: accepted }}
              onPress={() => setAcceptedTerms(accepted ? null : termsKey)}
              style={{ minHeight: 48, paddingVertical: 12 }}
            >
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                {accepted ? '☑' : '☐'} I agree to automatic monthly renewal under these terms.
              </Text>
            </Pressable>
          </Card>
        ) : null}
        {!online ? (
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Reconnect to manage billing.
          </Text>
        ) : null}
        {stale ? (
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Billing may be out of date. Refresh before changing payment or plan details.
          </Text>
        ) : null}
        {message ? (
          <Text
            accessibilityLiveRegion="polite"
            style={[theme.typography.body, { color: theme.colors.text }]}
          >
            {message}
          </Text>
        ) : null}
        <Button
          label={data.status === 'past_due' ? 'Manage payment method' : data.action.label}
          disabled={!online || stale || busy || paymentBlocked}
          onPress={() => run(() => onManage(data.action.kind))}
        />
        {onReviewPlan ? (
          <Button
            label={data.status === 'past_due' ? 'Update plan' : 'Change plan or cameras'}
            variant="secondary"
            disabled={!online || stale || busy || !planChangeAllowed}
            onPress={() => run(onReviewPlan)}
          />
        ) : null}
        {!planChangeAllowed ? (
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            {data.details?.planChangeBlockedReason ??
              'Resolve the overdue payment before changing plans.'}
          </Text>
        ) : null}
        {checkout && !data.details ? (
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Refresh billing to load the current plan and renewal terms before adding payment.
          </Text>
        ) : null}
        {!checkout && !portalAvailable ? (
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Billing access is unavailable. Contact support for help with your payment method.
          </Text>
        ) : null}
        {data.action.kind === 'checkout' && data.action.secondaryPortal ? (
          <Button
            label="Manage existing payment method"
            variant="secondary"
            disabled={!online || stale || busy || !portalAvailable}
            onPress={() => run(() => onManage('portal'))}
          />
        ) : null}
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          Payment details, invoices, and cancellation open securely with Stripe. Return here after
          finishing.
        </Text>
        <Button
          label="Refresh billing status"
          variant="quiet"
          disabled={!online || busy}
          onPress={() => run(onRefresh)}
        />
      </ScrollView>
    </AppScreen>
  );
}
