import type { MobileRoomQr, MobileRoomQrUpdate } from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Image } from 'expo-image';
import { useRef, useState } from 'react';
import { ScrollView, Share, StyleSheet, Text, View } from 'react-native';

import { ScreenModal } from '../../components/ui/screen-modal';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { StatePanel } from '../../components/ui/state-panel';
import { StatusPill } from '../../components/ui/status-pill';
import { isApiProblem } from '../../lib/api/envelope';
import { createRoomQr, loadRoomQr, updateRoomQr } from '../../lib/api/room-qr';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';

export function RoomQrSheet({
  bootstrap,
  roomId,
  onClose,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  roomId: string;
  onClose: () => void;
}>) {
  if (bootstrap.role === 'staff') return null;
  return (
    <RoomQrContents
      key={`${bootstrap.user.id}:${bootstrap.organization.id}:${roomId}`}
      bootstrap={bootstrap}
      roomId={roomId}
      onClose={onClose}
    />
  );
}

function RoomQrContents({
  bootstrap,
  roomId,
  onClose,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  roomId: string;
  onClose: () => void;
}>) {
  const theme = useAppTheme();
  const client = useQueryClient();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const query = useQuery({
    queryKey: mobileProductQueryKey(scope, 'room-qr', roomId),
    queryFn: ({ signal }) => loadRoomQr(roomId, { signal }),
    staleTime: 0,
  });
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const qr = query.data;
  const disabled = busy || query.isFetching || query.isError;

  async function change(action: MobileRoomQrUpdate['action'] | 'create') {
    if (!qr || disabled || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated =
        action === 'create'
          ? await createRoomQr(roomId)
          : await updateRoomQr(roomId, { action, expectedRevision: qr.revision });
      client.setQueryData<MobileRoomQr>(mobileProductQueryKey(scope, 'room-qr', roomId), updated);
      setNotice(
        action === 'regenerate'
          ? 'New code is ready. Replace any printed copies.'
          : action === 'disable'
            ? 'The code is disabled. Scanning it cannot update this room.'
            : 'The code is ready to use.',
      );
    } catch (failure) {
      setError(problemMessage(failure));
      // A lost response may still have changed the code. Refresh before any
      // further action; never silently repeat regeneration with a fresh revision.
      await query.refetch();
    } finally {
      setConfirmReplace(false);
      setBusy(false);
      inFlight.current = false;
    }
  }

  async function share() {
    if (!qr?.url || !qr.enabled || disabled) return;
    try {
      await Share.share({ title: `${qr.roomName} room code`, message: qr.url });
    } catch (failure) {
      setError(problemMessage(failure));
    }
  }

  return (
    <ScreenModal animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <AppScreen edges={['top', 'bottom', 'left', 'right']}>
        <ScrollView contentContainerStyle={{ padding: theme.spacing.xl, gap: theme.spacing.lg }}>
          <Button label="Close room QR code" onPress={onClose} variant="quiet" />
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            {qr?.roomName ?? 'Room QR code'}
          </Text>
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Staff scan this code to record stock in this room without signing in.
          </Text>
          {query.isError ? (
            <StatePanel
              title="QR code could not load"
              description={problemMessage(query.error)}
              actionLabel="Try again"
              onAction={() => {
                void query.refetch();
              }}
              tone="error"
            />
          ) : null}
          {!qr && query.isPending ? (
            <Text
              accessibilityRole="progressbar"
              accessibilityLabel="Loading room QR code"
              style={[theme.typography.body, { color: theme.colors.textMuted }]}
            >
              Loading room QR code…
            </Text>
          ) : null}
          {qr ? (
            <>
              {qr.imageUri && qr.url ? (
                <>
                  <View style={styles.status}>
                    <StatusPill
                      kind={qr.enabled ? 'healthy' : 'neutral'}
                      label={qr.enabled ? 'Ready to scan' : 'Disabled'}
                    />
                  </View>
                  <Image
                    accessible
                    accessibilityLabel={`QR code for ${qr.roomName}`}
                    source={{ uri: qr.imageUri }}
                    style={styles.qr}
                    contentFit="contain"
                  />
                  <Text
                    selectable
                    style={[theme.typography.caption, { color: theme.colors.textMuted }]}
                  >
                    {qr.url}
                  </Text>
                  <Button label="Share link" onPress={share} disabled={disabled || !qr.enabled} />
                  {!qr.enabled ? (
                    <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                      Enable this code to let staff use the existing printed copies again.
                    </Text>
                  ) : null}
                  {confirmReplace ? (
                    <View style={{ gap: theme.spacing.md }}>
                      <StatePanel
                        title="Replace this code?"
                        description="The printed code stops working. Share or print the new code after replacing it."
                      />
                      <Button
                        label="Replace code"
                        loading={busy}
                        onPress={() => change('regenerate')}
                        disabled={disabled}
                        variant="danger"
                      />
                      <Button
                        label="Keep current code"
                        onPress={() => setConfirmReplace(false)}
                        disabled={busy}
                        variant="quiet"
                      />
                    </View>
                  ) : (
                    <>
                      <Button
                        label={qr.enabled ? 'Disable code' : 'Enable code'}
                        loading={busy}
                        onPress={() => change(qr.enabled ? 'disable' : 'enable')}
                        disabled={disabled}
                        variant="secondary"
                      />
                      <Button
                        label="Regenerate code"
                        onPress={() => setConfirmReplace(true)}
                        disabled={disabled}
                        variant="quiet"
                      />
                    </>
                  )}
                </>
              ) : (
                <>
                  <StatePanel
                    title="No room code yet"
                    description="Create a code, then share its link or display it for staff to scan."
                  />
                  <Button
                    label="Create room code"
                    loading={busy}
                    disabled={disabled}
                    onPress={() => change('create')}
                  />
                </>
              )}
            </>
          ) : null}
          {notice ? (
            <Text
              accessibilityRole="alert"
              style={[theme.typography.body, { color: theme.colors.text }]}
            >
              {notice}
            </Text>
          ) : null}
          {error ? (
            <StatePanel title="Check the current code" description={error} tone="error" />
          ) : null}
        </ScrollView>
      </AppScreen>
    </ScreenModal>
  );
}

function problemMessage(error: unknown): string {
  return isApiProblem(error)
    ? error.message
    : error instanceof Error
      ? error.message
      : 'The code could not be updated. Check your connection and try again.';
}

const styles = StyleSheet.create({
  status: { alignItems: 'flex-start' },
  qr: { alignSelf: 'center', height: 256, width: 256, maxWidth: '100%' },
});
