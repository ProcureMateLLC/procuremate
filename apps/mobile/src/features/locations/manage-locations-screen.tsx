import { randomUUID } from 'expo-crypto';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { AppScreen } from '../../components/ui/app-screen';
import { ScreenHeader } from '../../components/ui/screen-header';
import { MenuRow } from '../../components/ui/menu-row';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import { loadLocations, saveLocation } from '../../lib/api/locations';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { RoomQrSheet } from './room-qr-sheet';

type Draft = {
  kind: 'building' | 'room';
  id?: string;
  name: string;
  address: string;
  buildingId: string;
  originalBuildingId?: string;
};

export function ManageLocationsScreen({
  bootstrap,
  online,
  onBack,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  online: boolean;
  onBack: () => void;
}>) {
  const theme = useAppTheme();
  const client = useQueryClient();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const query = useQuery({
    queryKey: mobileProductQueryKey(scope, 'locations'),
    queryFn: ({ signal }) => loadLocations({ signal }),
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [qrRoomId, setQrRoomId] = useState<string | null>(null);
  const key = useRef(randomUUID());
  function edit(next: Draft) {
    key.current = randomUUID();
    setDraft(next);
    setFailure(null);
    setDeleting(false);
  }
  async function refresh() {
    await client.invalidateQueries({ queryKey: mobileProductQueryKey(scope, 'locations') });
  }
  async function save() {
    if (!draft || !draft.name.trim() || saving || !online) return;
    setSaving(true);
    setFailure(null);
    let nameSaved = false;
    try {
      if (draft.kind === 'building') {
        await saveLocation(
          draft.id
            ? {
                action: 'rename_building',
                id: draft.id,
                name: draft.name.trim(),
                address: draft.address,
              }
            : { action: 'create_building', name: draft.name.trim(), address: draft.address },
          key.current,
        );
      } else if (draft.id) {
        await saveLocation(
          { action: 'rename_room', id: draft.id, name: draft.name.trim() },
          key.current,
        );
        nameSaved = true;
        if (draft.buildingId !== draft.originalBuildingId)
          await saveLocation(
            { action: 'move_room', id: draft.id, buildingId: draft.buildingId },
            `${key.current}:move`,
          );
      } else
        await saveLocation(
          { action: 'create_room', name: draft.name.trim(), buildingId: draft.buildingId },
          key.current,
        );
      setDraft(null);
    } catch (error) {
      const message =
        error && typeof error === 'object' && 'message' in error
          ? String(error.message)
          : 'Could not save. Reconnect and try again.';
      setFailure(nameSaved ? `Room name saved. Building change failed: ${message}` : message);
    } finally {
      setSaving(false);
      await refresh();
    }
  }
  async function remove() {
    if (!draft?.id || saving || !online) return;
    setSaving(true);
    setFailure(null);
    try {
      await saveLocation(
        { action: draft.kind === 'room' ? 'delete_room' : 'delete_building', id: draft.id },
        key.current,
      );
      setDraft(null);
      setDeleting(false);
    } catch (error) {
      setFailure(
        error && typeof error === 'object' && 'message' in error
          ? String(error.message)
          : 'Could not remove this location.',
      );
    } finally {
      setSaving(false);
      await refresh();
    }
  }
  return (
    <AppScreen>
      <ScreenHeader
        title={draft ? (draft.kind === 'room' ? 'Room details' : 'Building details') : 'Locations'}
        backLabel={draft ? 'Back to locations' : 'Back to Settings'}
        onBack={saving ? undefined : () => (draft ? setDraft(null) : onBack())}
      />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: theme.spacing.xl, gap: theme.spacing.lg }}
      >
        {bootstrap.role === 'staff' ? (
          <StatePanel
            title="Manager access required"
            description="Ask a manager to change buildings and rooms."
          />
        ) : (
          <>
            {!online ? (
              <StatePanel
                title="You’re offline"
                description="Reconnect before changing locations."
                tone="offline"
              />
            ) : null}
            {failure ? (
              <StatePanel title="Location not saved" description={failure} tone="error" />
            ) : null}
            {draft ? (
              <View style={{ gap: theme.spacing.lg }}>
                <Input
                  label={draft.kind === 'room' ? 'Room name' : 'Building name'}
                  value={draft.name}
                  maxLength={120}
                  editable={!saving}
                  onChangeText={(name) => setDraft({ ...draft, name })}
                />
                {draft.kind === 'building' ? (
                  <Input
                    label="Address"
                    value={draft.address}
                    maxLength={500}
                    editable={!saving}
                    onChangeText={(address) => setDraft({ ...draft, address })}
                  />
                ) : (
                  <View style={{ gap: theme.spacing.sm }}>
                    <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                      Building
                    </Text>
                    {query.data?.buildings
                      .filter((building) => building.id)
                      .map((building) => (
                        <Button
                          key={building.id}
                          label={building.name}
                          disabled={saving}
                          variant={draft.buildingId === building.id ? 'primary' : 'secondary'}
                          onPress={() => setDraft({ ...draft, buildingId: building.id! })}
                        />
                      ))}
                  </View>
                )}
                <Button
                  label={draft.kind === 'room' ? 'Save room' : 'Save building'}
                  loading={saving}
                  disabled={
                    !online || !draft.name.trim() || (draft.kind === 'room' && !draft.buildingId)
                  }
                  onPress={() => void save()}
                />
                {draft.kind === 'room' && draft.id && !saving ? (
                  <MenuRow
                    title="Room QR"
                    detail="View or share code"
                    icon="scan"
                    onPress={() => setQrRoomId(draft.id!)}
                  />
                ) : null}
                {draft.id ? (
                  <Button
                    label={`Remove ${draft.kind}`}
                    variant="quiet"
                    disabled={!online || saving}
                    onPress={() => setDeleting(true)}
                  />
                ) : null}
                {deleting ? (
                  <View style={{ gap: theme.spacing.sm }}>
                    <Text style={[theme.typography.body, { color: theme.colors.text }]}>
                      {draft.kind === 'room'
                        ? 'Remove this room? Its stock will move to Unassigned. No stock is lost.'
                        : 'Remove this building? Its rooms must be moved or removed first.'}
                    </Text>
                    <Button
                      label="Confirm removal"
                      loading={saving}
                      onPress={() => void remove()}
                    />
                    <Button
                      label="Keep location"
                      variant="quiet"
                      disabled={saving}
                      onPress={() => setDeleting(false)}
                    />
                  </View>
                ) : null}
              </View>
            ) : (
              <>
                {query.isPending ? (
                  <Text accessibilityRole="progressbar">Loading locations…</Text>
                ) : null}
                {query.isError ? (
                  <StatePanel
                    title="Locations could not load"
                    description="Reconnect and try again."
                    actionLabel="Try again"
                    onAction={() => void query.refetch()}
                    tone="error"
                  />
                ) : null}
                {query.data?.buildings.map((building) => (
                  <View key={building.id ?? 'none'} style={{ gap: theme.spacing.md }}>
                    <View
                      style={{ flexDirection: 'row', alignItems: 'center', gap: theme.spacing.md }}
                    >
                      <View
                        style={{
                          backgroundColor: theme.colors.aqua,
                          borderRadius: theme.radii.pill,
                          padding: theme.spacing.md,
                        }}
                      >
                        <Icon name="locations" color={theme.colors.navy} />
                      </View>
                      <Text
                        style={[theme.typography.bodyStrong, { color: theme.colors.text, flex: 1 }]}
                      >
                        {building.name}
                      </Text>
                      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                        {building.rooms.filter((room) => room.reservedKind === null).length} rooms
                      </Text>
                    </View>
                    {building.id ? (
                      <Button
                        label={`Edit ${building.name}`}
                        variant="quiet"
                        onPress={() =>
                          edit({
                            kind: 'building',
                            id: building.id!,
                            name: building.name,
                            address: building.address ?? '',
                            buildingId: '',
                          })
                        }
                      />
                    ) : null}
                    {building.rooms
                      .filter((room) => room.reservedKind === null)
                      .map((room) => (
                        <MenuRow
                          key={room.id}
                          title={room.name}
                          detail={building.name}
                          icon="locations"
                          onPress={() =>
                            edit({
                              kind: 'room',
                              id: room.id,
                              name: room.name,
                              address: '',
                              buildingId: building.id ?? '',
                              originalBuildingId: building.id ?? '',
                            })
                          }
                        />
                      ))}
                    {building.id ? (
                      <Button
                        label={`Add room to ${building.name}`}
                        disabled={!online}
                        onPress={() =>
                          edit({ kind: 'room', name: '', address: '', buildingId: building.id! })
                        }
                      />
                    ) : null}
                  </View>
                ))}
                <Button
                  label="Add building"
                  disabled={!online}
                  onPress={() => edit({ kind: 'building', name: '', address: '', buildingId: '' })}
                />
              </>
            )}
          </>
        )}
      </ScrollView>
      {qrRoomId ? (
        <RoomQrSheet bootstrap={bootstrap} roomId={qrRoomId} onClose={() => setQrRoomId(null)} />
      ) : null}
    </AppScreen>
  );
}
