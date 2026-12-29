import type { MobileTimelineEvent } from '@procuremate/shared-types';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { MenuRow } from '../../components/ui/menu-row';
import { ScreenHeader } from '../../components/ui/screen-header';
import { ScreenModal } from '../../components/ui/screen-modal';
import { StatePanel } from '../../components/ui/state-panel';
import { undoChange } from '../../lib/api/inventory';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import type { ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { eventDisplayLabel, formatDelta, formatNumber, sourceLabel } from './presentation';

export function TimelineEventDetails({
  event,
  bootstrap,
  stale,
  onClose,
  onItemPress,
  onRoomPress,
}: Readonly<{
  event: MobileTimelineEvent;
  bootstrap: ReadyMobileBootstrap;
  stale: boolean;
  onClose: () => void;
  onItemPress?: (id: string) => void;
  onRoomPress?: (id: string) => void;
}>) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const detail = event.detail;
  const canUndo = bootstrap.capabilities.item_edit && !stale;

  async function undo(id: string) {
    if (inFlight.current || !canUndo) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      await undoChange({ changeId: id });
      setConfirmId(null);
      onClose();
      await Promise.all(
        mobileInvalidationPlan(
          { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
          'inventory',
        ).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
    } catch {
      setError('Could not undo this change. Refresh activity and try again.');
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  function undoButton(id: string, eligible: boolean) {
    if (!eligible || !bootstrap.capabilities.item_edit) return null;
    return (
      <Button
        label="Undo this change"
        variant="secondary"
        disabled={!canUndo || saving}
        onPress={() => {
          setError(null);
          setConfirmId(id);
        }}
      />
    );
  }

  return (
    <ScreenModal
      visible
      presentationStyle="fullScreen"
      animationType={theme.reducedMotion ? 'none' : 'slide'}
      onRequestClose={() => {
        if (!saving) onClose();
      }}
    >
      <AppScreen>
        <ScreenHeader
          title="Event details"
          onBack={saving ? undefined : onClose}
          backLabel="Back to activity"
        />
        <ScrollView
          contentContainerStyle={{ padding: theme.spacing.xl, gap: theme.spacing.xl }}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.stack}>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {sourceLabel(event.source)} · {eventDisplayLabel(event.event)}
            </Text>
            <Text
              accessibilityRole="header"
              style={[theme.typography.title, { color: theme.colors.text }]}
            >
              {event.item}
            </Text>
            <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
              {event.event === 'moved'
                ? `${formatNumber(event.quantity)} units moved`
                : event.event === 'rearranged'
                  ? 'Items moved within the camera view. Counts did not change.'
                  : `${formatDelta(event.delta, event.quantity)} ${detail?.unit ?? 'units'}`}
            </Text>
          </View>

          {detail ? (
            <Card>
              <View style={styles.stack}>
                <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                  {detail.state === 'corrected'
                    ? 'Corrected'
                    : detail.state === 'correction'
                      ? 'Correction'
                      : detail.state === 'count_unchanged'
                        ? 'Count unchanged'
                        : 'Applied'}
                </Text>
                {detail.kind === 'change' ? (
                  <Balance before={detail.before} after={detail.after} unit={detail.unit} />
                ) : null}
                {event.event === 'moved' ? (
                  <>
                    <Field label="From" value={event.fromRoom ?? 'Room not recorded'} />
                    <Field label="To" value={event.toRoom ?? 'Room not recorded'} />
                    <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                      Total stock did not change.
                    </Text>
                  </>
                ) : null}
                {detail.undoOfChangeId ? (
                  <Text style={[theme.typography.body, { color: theme.colors.text }]}>
                    This correction reverses an earlier change. Both records stay in history.
                  </Text>
                ) : null}
                {detail.undoneByChangeId ? (
                  <Text style={[theme.typography.body, { color: theme.colors.text }]}>
                    A later correction reversed this change.
                  </Text>
                ) : null}
              </View>
            </Card>
          ) : (
            <StatePanel
              title="More details unavailable"
              description="This saved event has no historical counts or correction details. Refresh activity to try again."
            />
          )}

          <View style={styles.stack}>
            <Field label="When" value={formatTimestamp(event.when)} />
            <Field label="Source" value={sourceLabel(event.source)} />
            <Field label="Recorded by" value={event.who ?? 'Person not recorded'} />
            {event.event !== 'moved' ? (
              <Field label="Room" value={event.room ?? 'Room not recorded'} />
            ) : null}
            {detail?.note ? <Field label="Note" value={detail.note} /> : null}
          </View>
          {event.source === 'camera' ? (
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              Camera video stays on your facility computer. No image is available here. Review
              decisions happen in Track → Review.
            </Text>
          ) : null}

          {detail && detail.children.length > 1 ? (
            <View style={{ gap: theme.spacing.lg }}>
              <Text
                accessibilityRole="header"
                style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
              >
                Changes in this group
              </Text>
              {detail.children.map((child) => (
                <Card key={child.id}>
                  <View style={styles.stack}>
                    <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                      {formatDelta(child.delta, Math.abs(child.delta))} ·{' '}
                      {formatTimestamp(child.when)}
                    </Text>
                    <Balance before={child.before} after={child.after} unit={detail.unit} />
                    <Field label="Recorded by" value={child.who ?? 'Person not recorded'} />
                    <Field label="Source" value={sourceLabel(child.source)} />
                    {child.note ? <Field label="Note" value={child.note} /> : null}
                    {child.undoneByChangeId ? (
                      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                        Reversed by a later correction.
                      </Text>
                    ) : null}
                    {child.undoOfChangeId ? (
                      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                        Reverses an earlier change.
                      </Text>
                    ) : null}
                    {undoButton(child.id, child.undoable)}
                  </View>
                </Card>
              ))}
            </View>
          ) : null}

          {detail?.itemId && onItemPress ? (
            <MenuRow
              title="View item"
              detail="Current count and item history"
              icon="track"
              onPress={() => {
                onClose();
                onItemPress(detail.itemId!);
              }}
            />
          ) : null}
          {detail?.roomId && onRoomPress ? (
            <MenuRow
              title="View room"
              detail={event.room ?? 'Room inventory'}
              icon="locations"
              onPress={() => {
                onClose();
                onRoomPress(detail.roomId!);
              }}
            />
          ) : null}
          {detail?.fromRoomId && onRoomPress ? (
            <MenuRow
              title="View source room"
              detail={event.fromRoom ?? 'Room inventory'}
              icon="locations"
              onPress={() => {
                onClose();
                onRoomPress(detail.fromRoomId!);
              }}
            />
          ) : null}
          {detail?.toRoomId && onRoomPress ? (
            <MenuRow
              title="View destination room"
              detail={event.toRoom ?? 'Room inventory'}
              icon="locations"
              onPress={() => {
                onClose();
                onRoomPress(detail.toRoomId!);
              }}
            />
          ) : null}
          {detail ? undoButton(event.id, detail.undoable) : null}
          {stale ? (
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              Showing saved activity. Refresh before making a correction.
            </Text>
          ) : null}
          {confirmId ? (
            <Card>
              <View style={styles.stack}>
                <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                  Undo this recorded change?
                </Text>
                <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                  This reverses the quantity change. A correction stays in history; the original is
                  kept.
                </Text>
                <Button
                  label="Confirm undo"
                  loading={saving}
                  disabled={!canUndo}
                  onPress={() => void undo(confirmId)}
                />
                <Button
                  label="Keep change"
                  variant="quiet"
                  disabled={saving}
                  onPress={() => setConfirmId(null)}
                />
              </View>
            </Card>
          ) : null}
          {error ? (
            <Text
              accessibilityRole="alert"
              style={[theme.typography.body, { color: theme.colors.criticalText }]}
            >
              {error}
            </Text>
          ) : null}
        </ScrollView>
      </AppScreen>
    </ScreenModal>
  );
}

function Balance({
  before,
  after,
  unit,
}: Readonly<{ before: number | null; after: number | null; unit: string | null }>) {
  const theme = useAppTheme();
  return (
    <View style={styles.stack}>
      <View style={styles.balance}>
        <Field label="Before" value={before === null ? 'Unavailable' : formatNumber(before)} />
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.textMuted }]}>→</Text>
        <Field label="After" value={after === null ? 'Unavailable' : formatNumber(after)} />
      </View>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        {unit ?? 'Units'} at this event
      </Text>
    </View>
  );
}

function Field({ label, value }: Readonly<{ label: string; value: string }>) {
  const theme = useAppTheme();
  return (
    <View style={styles.stack}>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>{label}</Text>
      <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>{value}</Text>
    </View>
  );
}

function formatTimestamp(value: string) {
  return new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(value),
  );
}

const styles = StyleSheet.create({
  stack: { gap: 8 },
  balance: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 24 },
});
