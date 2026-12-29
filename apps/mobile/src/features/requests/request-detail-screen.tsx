import type { MobileRequestDetail } from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { ProductImage } from '../../components/ui/product-image';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import { StatusPill } from '../../components/ui/status-pill';
import { isApiProblem } from '../../lib/api/envelope';
import {
  approveRequest,
  declineRequest,
  loadRequestDetail,
  receiveRequest,
  sendRequest,
} from '../../lib/api/requests';
import { parseRouteUuid } from '../../lib/navigation/route-id';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatRequestDate, requestProgressCopy, requestStatusPresentation } from './presentation';

export function RequestDetailScreen({
  bootstrap,
  mutationsEnabled,
  onBack,
  requestId,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  mutationsEnabled: boolean;
  onBack: () => void;
  requestId: string | string[] | undefined;
}>) {
  const parsed = parseRouteUuid(requestId);
  if (parsed === null) return <InvalidRequestDetail onBack={onBack} />;
  return (
    <ValidRequestDetail
      bootstrap={bootstrap}
      mutationsEnabled={mutationsEnabled}
      onBack={onBack}
      requestId={parsed}
    />
  );
}

function ValidRequestDetail({
  bootstrap,
  mutationsEnabled,
  onBack,
  requestId,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  mutationsEnabled: boolean;
  onBack: () => void;
  requestId: string;
}>) {
  const queryClient = useQueryClient();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const requestQuery = useQuery({
    queryKey: mobileProductQueryKey(scope, 'request', requestId),
    queryFn: ({ signal }) => loadRequestDetail(requestId, { signal }),
  });
  const mutationsAvailable = mutationsEnabled && !isOffline(requestQuery.error);
  const retry = () => {
    void requestQuery.refetch();
  };

  if (requestQuery.data === undefined) {
    if (requestQuery.isPending) return <DetailLoadingScreen onBack={onBack} />;
    return <DetailFailureScreen error={requestQuery.error} onBack={onBack} onRetry={retry} />;
  }

  return (
    <RequestDetailContent
      actionsEnabled={bootstrap.capabilities.request_actions && mutationsAvailable}
      detail={requestQuery.data}
      error={requestQuery.isError ? requestQuery.error : null}
      mutationsEnabled={mutationsAvailable}
      onActionComplete={async () => {
        await Promise.all(
          mobileInvalidationPlan(scope, 'request').map((queryKey) =>
            queryClient.invalidateQueries({ queryKey }),
          ),
        );
      }}
      onBack={onBack}
      onRetry={retry}
    />
  );
}

function RequestDetailContent({
  actionsEnabled,
  detail,
  error,
  mutationsEnabled,
  onActionComplete,
  onBack,
  onRetry,
}: Readonly<{
  actionsEnabled: boolean;
  detail: MobileRequestDetail;
  error: unknown;
  mutationsEnabled: boolean;
  onActionComplete: () => Promise<void>;
  onBack: () => void;
  onRetry: () => void;
}>) {
  const theme = useAppTheme();
  const request = detail.request;
  const status = requestStatusPresentation(request.status);
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.lg, padding: theme.spacing.xl }}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.heading}>
          <ScreenHeader title="Request detail" onBack={onBack} />
          <View style={styles.titleRow}>
            <ProductImage name={request.productName} sourceUrl={null} size={64} />
            <Text
              accessibilityRole="header"
              style={[theme.typography.bodyStrong, styles.title, { color: theme.colors.text }]}
            >
              {request.productName}
            </Text>
            <StatusPill kind={status.kind} label={status.label} />
          </View>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            Request detail
          </Text>
        </View>

        {error !== null ? (
          isOffline(error) ? (
            <StatePanel
              actionLabel="Try again"
              description="Showing the saved request. Reconnect before changing its status."
              onAction={onRetry}
              title="Connect to continue"
              tone="offline"
            />
          ) : (
            <StatePanel
              actionLabel="Try again"
              description={problemMessage(error) ?? 'Showing the last request detail available.'}
              onAction={onRetry}
              title="Request may be out of date"
              tone="empty"
            />
          )
        ) : !mutationsEnabled ? (
          <StatePanel
            description="Showing the saved request. Reconnect before changing its status."
            title="Connect to continue"
            tone="offline"
          />
        ) : null}

        <View
          style={[
            styles.hero,
            {
              backgroundColor: theme.colors.aquaSoft,
              borderRadius: theme.radii.lg,
              padding: theme.spacing.xl,
            },
          ]}
        >
          <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
            Requested quantity
          </Text>
          <Text style={[theme.typography.display, { color: theme.colors.text }]}>
            {request.requestedQuantity}
          </Text>
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            {request.destination}
          </Text>
        </View>

        <Card>
          <View style={styles.detailList}>
            <DetailLine label="Requested by" value={request.requestedBy} />
            <DetailLine label="Requested" value={formatRequestDate(request.requestedAt)} />
            <DetailLine label="Room" value={detail.destination.roomName} />
            {detail.destination.buildingName === null ? null : (
              <DetailLine label="Building" value={detail.destination.buildingName} />
            )}
            <DetailLine
              label="Item type"
              value={detail.isFreeform ? 'New item request' : 'Tracked item'}
            />
            <DetailLine label="Status" value={status.label} />
            <DetailLine label="Next step" value={requestProgressCopy(request)} />
            {detail.lifecycle.decidedAt === null ? null : (
              <DetailLine
                label="Decision date"
                value={formatRequestDate(detail.lifecycle.decidedAt)}
              />
            )}
            {detail.lifecycle.sentAt === null ? null : (
              <DetailLine label="Sent date" value={formatRequestDate(detail.lifecycle.sentAt)} />
            )}
            {detail.lifecycle.receivedAt === null ? null : (
              <DetailLine
                label="Received date"
                value={formatRequestDate(detail.lifecycle.receivedAt)}
              />
            )}
            {detail.note === null ? null : <DetailLine label="Note" value={detail.note} />}
            {request.denialReason === null ? null : (
              <DetailLine label="Reason" value={request.denialReason} />
            )}
            {request.receivedQuantity === null ? null : (
              <DetailLine label="Received" value={String(request.receivedQuantity)} />
            )}
          </View>
        </Card>

        {!actionsEnabled || request.allowedActions.length === 0 ? null : (
          <RequestActionPanel detail={detail} onActionComplete={onActionComplete} />
        )}
      </ScrollView>
    </AppScreen>
  );
}

type RequestIntent = 'approve' | 'decline' | 'send' | 'receive';

function RequestActionPanel({
  detail,
  onActionComplete,
}: Readonly<{ detail: MobileRequestDetail; onActionComplete: () => Promise<void> }>) {
  const theme = useAppTheme();
  const [intent, setIntent] = useState<RequestIntent | null>(null);
  const [reason, setReason] = useState('');
  const [receivedQuantity, setReceivedQuantity] = useState(
    String(detail.request.requestedQuantity),
  );
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const requestKey = useRef<string | null>(null);
  const inFlight = useRef(false);

  const begin = (action: RequestIntent) => {
    setIntent(action);
    setProblem(null);
    setNotice(null);
    requestKey.current = createRequestActionKey(action);
  };
  const cancel = () => {
    if (inFlight.current) return;
    setIntent(null);
    setProblem(null);
    requestKey.current = null;
  };
  const confirm = async () => {
    if (intent === null || requestKey.current === null || inFlight.current) return;
    const parsedQuantity = Number(receivedQuantity);
    if (intent === 'decline' && reason.trim().length === 0) {
      setProblem('Add a short reason so the requester knows what to do next.');
      return;
    }
    if (
      intent === 'receive' &&
      (!Number.isInteger(parsedQuantity) || parsedQuantity < 0 || parsedQuantity > 100_000)
    ) {
      setProblem('Enter the whole number that actually arrived.');
      return;
    }

    inFlight.current = true;
    setPending(true);
    setProblem(null);
    try {
      if (intent === 'approve') {
        await approveRequest(detail.request.id, requestKey.current);
      } else if (intent === 'decline') {
        await declineRequest(detail.request.id, reason.trim(), requestKey.current);
      } else if (intent === 'send') {
        await sendRequest(detail.request.id, requestKey.current);
      } else {
        await receiveRequest(detail.request.id, parsedQuantity, requestKey.current);
      }
      setNotice(requestActionSuccess(intent));
      setIntent(null);
      requestKey.current = null;
      await onActionComplete();
    } catch (actionError) {
      setProblem(problemMessage(actionError) ?? 'The request could not be updated. Try again.');
      await onActionComplete();
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  return (
    <Card>
      <View style={{ gap: theme.spacing.md }}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>Next action</Text>
        {notice === null ? null : (
          <Text
            accessibilityLiveRegion="polite"
            style={[theme.typography.body, { color: theme.colors.healthy }]}
          >
            {notice}
          </Text>
        )}
        {intent === null ? (
          <View style={{ gap: theme.spacing.sm }}>
            {detail.request.allowedActions.includes('approve') ? (
              <Button label="Approve request" onPress={() => begin('approve')} />
            ) : null}
            {detail.request.allowedActions.includes('decline') ? (
              <Button label="Decline request" onPress={() => begin('decline')} variant="quiet" />
            ) : null}
            {detail.request.allowedActions.includes('send') ? (
              <Button label="Mark as sent" onPress={() => begin('send')} />
            ) : null}
            {detail.request.allowedActions.includes('receive') ? (
              <Button label="Confirm arrival" onPress={() => begin('receive')} />
            ) : null}
          </View>
        ) : (
          <View style={{ gap: theme.spacing.md }}>
            <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
              {requestActionPrompt(intent, detail.request.productName)}
            </Text>
            {intent === 'decline' ? (
              <Input
                accessibilityLabel="Reason for declining"
                label="Reason"
                onChangeText={setReason}
                placeholder="What should they do instead?"
                value={reason}
              />
            ) : null}
            {intent === 'receive' ? (
              <Input
                accessibilityLabel="Quantity received"
                keyboardType="number-pad"
                label="Quantity received"
                onChangeText={setReceivedQuantity}
                value={receivedQuantity}
              />
            ) : null}
            {problem === null ? null : (
              <Text
                accessibilityRole="alert"
                style={[theme.typography.caption, { color: theme.colors.critical }]}
              >
                {problem}
              </Text>
            )}
            <Button
              disabled={pending}
              label={pending ? 'Saving…' : requestActionConfirmLabel(intent)}
              onPress={() => {
                void confirm();
              }}
            />
            <Button disabled={pending} label="Cancel" onPress={cancel} variant="quiet" />
          </View>
        )}
      </View>
    </Card>
  );
}

function requestActionPrompt(action: RequestIntent, productName: string): string {
  if (action === 'approve') {
    return `Approve the request for ${productName}? Counts will not move yet.`;
  }
  if (action === 'decline') {
    return `Decline the request for ${productName} with a clear reason.`;
  }
  if (action === 'send') {
    return `Mark ${productName} as sent? Counts move only when arrival is confirmed.`;
  }
  return `Record what actually arrived for ${productName}. This updates the authoritative count.`;
}

function requestActionConfirmLabel(action: RequestIntent): string {
  if (action === 'approve') return 'Confirm approval';
  if (action === 'decline') return 'Confirm decline';
  if (action === 'send') return 'Confirm sent';
  return 'Confirm received';
}

function requestActionSuccess(action: RequestIntent): string {
  if (action === 'approve') return 'Request approved.';
  if (action === 'decline') return 'Request declined.';
  if (action === 'send') return 'Request marked as sent.';
  return 'Arrival recorded and counts refreshed.';
}

function createRequestActionKey(action: RequestIntent): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `request-${action}-${globalThis.crypto.randomUUID()}`;
  }
  return `request-${action}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function DetailLine({ label, value }: Readonly<{ label: string; value: string }>) {
  const theme = useAppTheme();
  return (
    <View style={styles.detailLine}>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>{label}</Text>
      <Text style={[theme.typography.bodyStrong, styles.detailValue, { color: theme.colors.text }]}>
        {value}
      </Text>
    </View>
  );
}

function InvalidRequestDetail({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <StatePanel
          description="This request link is invalid. Return to Requests and choose it again."
          title="Invalid request link"
        />
      </View>
    </AppScreen>
  );
}

function DetailLoadingScreen({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <View
          accessibilityLabel="Loading request detail"
          accessibilityRole="progressbar"
          style={{ gap: theme.spacing.lg }}
        >
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            Loading request
          </Text>
        </View>
      </View>
    </AppScreen>
  );
}

function DetailFailureScreen({
  error,
  onBack,
  onRetry,
}: Readonly<{ error: unknown; onBack: () => void; onRetry: () => void }>) {
  const theme = useAppTheme();
  const notFound = isApiProblem(error) && error.kind === 'not_found';
  const offline = isOffline(error);
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <StatePanel
          actionLabel={notFound ? undefined : 'Try again'}
          description={
            notFound
              ? 'This request is unavailable or is not visible in your current workspace.'
              : offline
                ? 'Connect to the internet to load this request.'
                : (problemMessage(error) ?? 'ProcureMate could not load this request.')
          }
          onAction={notFound ? undefined : onRetry}
          title={
            notFound ? 'Request not found' : offline ? "You're offline" : 'Request could not load'
          }
          tone={notFound ? 'empty' : offline ? 'offline' : 'error'}
        />
      </View>
    </AppScreen>
  );
}

function isOffline(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'offline';
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  centered: { flex: 1, justifyContent: 'center' },
  detailLine: { flexDirection: 'row', gap: 16, justifyContent: 'space-between' },
  detailList: { gap: 16 },
  detailValue: { flex: 1, textAlign: 'right' },
  heading: { gap: 4 },
  hero: { gap: 6 },
  title: { flex: 1 },
  titleRow: { alignItems: 'center', flexDirection: 'row', gap: 12 },
});
