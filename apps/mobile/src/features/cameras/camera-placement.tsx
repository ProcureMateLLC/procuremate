import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { Button } from '../../components/ui/button';
import { StatePanel } from '../../components/ui/state-panel';
import { assignCamera } from '../../lib/api/cameras';
import { isApiProblem } from '../../lib/api/envelope';
import { loadLocations } from '../../lib/api/locations';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';

export function CameraPlacement({
  bootstrap,
  cameraId,
  roomId,
  onDone,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  cameraId: string;
  roomId: string | null;
  onDone: () => void;
}>) {
  const theme = useAppTheme();
  const client = useQueryClient();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const query = useQuery({
    queryKey: mobileProductQueryKey(scope, 'locations'),
    queryFn: ({ signal }) => loadLocations({ signal }),
  });
  const [selected, setSelected] = useState(roomId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    if (!selected || busy) return;
    setBusy(true);
    setError(null);
    try {
      await assignCamera(cameraId, selected);
      await Promise.all([
        client.invalidateQueries({ queryKey: mobileProductQueryKey(scope, 'cameras') }),
        client.invalidateQueries({ queryKey: mobileProductQueryKey(scope, 'locations') }),
      ]);
      onDone();
    } catch (cause) {
      // A refusal (a retired browser camera) says why in the server's words;
      // retrying it would only be refused again.
      setError(
        isApiProblem(cause) && cause.kind === 'conflict'
          ? cause.message
          : cause instanceof Error
            ? cause.message
            : 'Camera could not be placed. Try again.',
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: theme.spacing.md }}>
      <Text
        accessibilityRole="header"
        style={[theme.typography.title, { color: theme.colors.text }]}
      >
        Place camera
      </Text>
      <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
        Choose the room this camera watches. Its name follows the room.
      </Text>
      {query.isPending ? <Text accessibilityRole="progressbar">Loading rooms…</Text> : null}
      {query.isError ? (
        <StatePanel
          title="Rooms could not load"
          description="Reconnect and try again."
          actionLabel="Try again"
          onAction={() => void query.refetch()}
          tone="error"
        />
      ) : null}
      {query.data?.buildings.flatMap((building) =>
        building.rooms
          .filter((room) => room.reservedKind === null)
          .map((room) => (
            <Button
              key={room.id}
              label={`${building.name} · ${room.name}`}
              variant="secondary"
              selected={selected === room.id}
              disabled={busy}
              onPress={() => setSelected(room.id)}
            />
          )),
      )}
      {error ? <StatePanel title="Camera was not placed" description={error} tone="error" /> : null}
      <Button label="Save room" disabled={!selected || busy} onPress={() => void save()} />
      <Button label="Cancel" variant="quiet" disabled={busy} onPress={onDone} />
    </View>
  );
}
