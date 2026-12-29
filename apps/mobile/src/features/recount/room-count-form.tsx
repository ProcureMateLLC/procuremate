import { ScreenModal } from '../../components/ui/screen-modal';
import type { ScanCaptureSource } from '../scan/scan-screen';
import { getRuntimeCaptureQueue } from '../../lib/offline/runtime-capture-queue';
import type { MobileRecountRoom, MobileScanCommitReceipt } from '@procuremate/shared-types';
import { useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { AppScreen } from '../../components/ui/app-screen';
import { ProductImage } from '../../components/ui/product-image';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { createRoomItems, loadItemDetail } from '../../lib/api/inventory';
import { ItemIdentityPicker, type ItemIdentityChoice } from '../inventory/item-identity-picker';
import { planIdentityCounts } from './identity-plan';
import { commitScanCount } from '../../lib/api/scan';
import type { MobileProductQueryScope } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import type { ScanReviewItem } from '../scan/presentation';
import { ignoredCaptureNote, prefillFromCapture } from './capture-prefill';
import { mergeRecountReceipts, planRecountCommits } from './commit-plan';
import { loadRoomLines, type RecountLine } from './room-lines';
import { ShelfCapture } from './shelf-capture';
import { summarizeRecountReceipt, type RecountSummary } from './summary';

type RoomCountFormProps = Readonly<{
  /**
   * The capture queue's tenant scope — present only where the Scan screen
   * would open a camera (a live session, not an offline copy). Absent, the
   * "Capture shelf" action is not offered at all.
   */
  captureScope?: MobileProductQueryScope | null;
  commitCount?: typeof commitScanCount;
  initialMode?: 'review' | 'edit';
  isLastRoom: boolean;
  /** Advance without writing: skip, or move on after the summary. */
  onAdvance: () => void;
  /** Refresh the caches a landed count changed. */
  onSaved: () => Promise<unknown>;
  room: MobileRecountRoom;
}>;

type RoomLoad =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'failed'; error: unknown }>
  | Readonly<{ status: 'ready'; lines: readonly RecountLine[] }>;

function mintRecountKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `recount-${globalThis.crypto.randomUUID()}`;
  }
  return `recount-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function isOffline(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'offline';
}

function isWholeCount(draft: string): boolean {
  const parsed = Number(draft);
  return draft.trim() !== '' && Number.isInteger(parsed) && parsed >= 0 && parsed <= 2_147_483_647;
}

/**
 * "Confirm what is here" for one room (spec C2): every live item listed with
 * its current count prefilled, every line — edited or not — sent through
 * `commit_scan_count` on Save, and the receipt rendered as the finding (C3)
 * before the person moves on.
 *
 * One replay key per room attempt, the rule `CorrectCount` and
 * `TypedItemsForm` follow: minted when the form mounts, HELD across a failed
 * save so a retry replays the ledger receipt instead of counting the shelf
 * twice, rotated only after success. A room past the server's per-request
 * cap goes as numbered chunks under that one key (`commit-plan.ts`).
 *
 * The optional shelf photo (`ShelfCapture`) only prefills numbers on this
 * form; the person still checks every one and taps Save, and the same key
 * rule applies to what they save.
 */
export function RoomCountForm({
  captureScope = null,
  commitCount = commitScanCount,
  initialMode = 'edit',
  isLastRoom,
  onAdvance,
  onSaved,
  room,
}: RoomCountFormProps) {
  const theme = useAppTheme();
  const [load, setLoad] = useState<RoomLoad>({ status: 'loading' });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [summary, setSummary] = useState<RecountSummary | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [mode, setMode] = useState(initialMode);
  // Lines whose number came from the camera and has not been touched since —
  // the "from camera" hint lives exactly as long as the number is the camera's.
  const [fromCamera, setFromCamera] = useState<ReadonlySet<string>>(new Set());
  const [ignored, setIgnored] = useState(0);
  const [corrections, setCorrections] = useState<Readonly<Record<string, ItemIdentityChoice>>>({});
  const [editingIdentity, setEditingIdentity] = useState<string | null>(null);
  const [pendingIdentity, setPendingIdentity] = useState<ItemIdentityChoice | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const resolvedCorrections = useRef<Readonly<Record<string, ItemIdentityChoice>> | null>(null);
  const [resolvedReview, setResolvedReview] = useState<Readonly<
    Record<string, ItemIdentityChoice>
  > | null>(null);
  const createAttempts = useRef(new Map<string, { key: string; itemIds?: readonly string[] }>());
  const key = useRef(mintRecountKey());
  const captureSources = useRef<ScanCaptureSource[]>([]);
  async function releaseCaptureSources() {
    const sources = captureSources.current;
    await Promise.all(
      sources.map(({ record, scope }) =>
        getRuntimeCaptureQueue().completeAnalysis(scope, record.id),
      ),
    );
    captureSources.current = [];
  }
  function skipRoom() {
    void releaseCaptureSources().catch(() => undefined);
    onAdvance();
  }

  // Every page before anything renders — a room is counted whole or not at
  // all. The form mounts per room (keyed on the room id) already loading;
  // "Try again" flips back to loading and bumps `loadAttempt` to re-run this.
  useEffect(() => {
    const controller = new AbortController();
    loadRoomLines(room.id, { signal: controller.signal })
      .then((lines) => {
        if (controller.signal.aborted) return;
        setDrafts(Object.fromEntries(lines.map((line) => [line.id, String(line.quantityOnHand)])));
        setLoad({ status: 'ready', lines });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setLoad({ status: 'failed', error });
      });
    return () => controller.abort();
  }, [room.id, loadAttempt]);

  const lines = load.status === 'ready' ? load.lines : [];
  const correctionSourceByTarget = new Map<string, string>();
  for (const [sourceId, choice] of Object.entries(corrections)) {
    if (choice.id && choice.id !== sourceId) correctionSourceByTarget.set(choice.id, sourceId);
  }
  const displayedDraft = (id: string) => drafts[correctionSourceByTarget.get(id) ?? id] ?? '';
  const allValid = lines.every((line) => isWholeCount(displayedDraft(line.id)));

  function applyCapture(items: readonly ScanReviewItem[], source: ScanCaptureSource) {
    captureSources.current.push(source);
    const prefill = prefillFromCapture(lines, items);
    setDrafts((current) => ({
      ...current,
      ...Object.fromEntries(
        Object.entries(prefill.counts).map(([id, count]) => [id, String(count)]),
      ),
    }));
    // Union, not replace: a line an earlier photo filled that this one missed
    // still holds the camera's number, so it keeps the camera's hint.
    setFromCamera((current) => new Set([...current, ...Object.keys(prefill.counts)]));
    setIgnored(prefill.ignored);
    setFailure(null);
    setCapturing(false);
  }

  async function save() {
    if (load.status !== 'ready' || !allValid || saving) return;
    setSaving(true);
    setFailure(null);
    try {
      // Validate the staged choices before any catalog write or frozen attempt.
      planIdentityCounts(
        load.lines,
        drafts,
        Object.fromEntries(
          Object.entries(corrections).map(([id, choice]) => [
            id,
            {
              ...choice,
              id: choice.id ?? `new:${choice.name.trim().toLowerCase()}`,
            },
          ]),
        ),
      );
      if (
        Object.keys(corrections).length > 0 &&
        load.lines.length +
          Object.values(corrections).filter((choice) => choice.id === null).length >
          100
      ) {
        throw new Error(
          'This room is too large to correct item names together. Correct one item from Scan.',
        );
      }
      // A completed catalog receipt can be reused without repeating creation.
      let resolved = resolvedCorrections.current;
      if (resolved === null) {
        const pending = Object.entries(corrections).filter(([, choice]) => choice.id === null);
        const named = { ...corrections };
        if (pending.length > 0) {
          const payload = pending.map(([, choice]) => ({ display_name: choice.name, quantity: 0 }));
          const payloadKey = JSON.stringify(payload);
          let attempt = createAttempts.current.get(payloadKey);
          if (!attempt) {
            attempt = { key: `${key.current}:names:${createAttempts.current.size}` };
            createAttempts.current.set(payloadKey, attempt);
          }
          if (!attempt.itemIds) {
            const created = await createRoomItems({
              roomId: room.id,
              requestKey: attempt.key,
              lines: payload,
            });
            attempt.itemIds = created.item_ids;
          }
          for (const [index, [id]] of pending.entries()) {
            const itemId = attempt.itemIds[index];
            if (!itemId) throw new Error('Could not resolve the corrected item.');
            const { item } = await loadItemDetail(itemId);
            if (item.id !== itemId || item.room?.id !== room.id) {
              throw new Error(
                'The resolved item is no longer in this room. Choose the item again.',
              );
            }
            named[id] = { id: item.id, name: item.displayName, unit: item.unit ?? 'each' };
          }
          // Canonical aliases can resolve different labels to one stock row.
          // Validate before freezing anything, so the choices remain editable.
          planIdentityCounts(load.lines, drafts, named);
          setResolvedReview(named);
          return;
        }
        resolved = named;
      }
      const commitLines = planIdentityCounts(load.lines, drafts, resolved);
      // Corrections must land together; a large ordinary room may chunk its
      // count, but never split a replacement identity from its old count.
      if (Object.keys(resolved).length > 0 && commitLines.length > 100) {
        throw new Error(
          'This room is too large to correct item names together. Correct one item from Scan.',
        );
      }
      // From the first count request onward, freeze both identities and counts
      // across retries. Catalog-only errors above leave the draft editable.
      resolvedCorrections.current = resolved;
      setSubmitted(true);
      const receipts: MobileScanCommitReceipt[] = [];
      for (const chunk of planRecountCommits(commitLines, key.current)) {
        receipts.push(
          await commitCount({
            idempotencyKey: chunk.idempotencyKey,
            roomId: room.id,
            lines: chunk.lines,
          }),
        );
      }
      // Only now is this room attempt spent — the next save is a new count.
      key.current = mintRecountKey();
      setSummary(
        summarizeRecountReceipt(mergeRecountReceipts(receipts), [
          ...load.lines,
          ...Object.values(resolved).flatMap((choice) =>
            choice.id ? [{ id: choice.id, name: choice.name }] : [],
          ),
        ]),
      );
      await releaseCaptureSources().catch(() => undefined);
      await onSaved();
    } catch (caught) {
      setFailure(
        isOffline(caught)
          ? 'Reconnect to save this count. Your numbers are kept.'
          : caught instanceof Error
            ? caught.message
            : 'Could not save this room. Your numbers are kept — try again.',
      );
    } finally {
      setSaving(false);
    }
  }

  if (summary !== null) {
    return <RoomCountSummary isLastRoom={isLastRoom} onAdvance={onAdvance} summary={summary} />;
  }

  if (load.status === 'loading') {
    return (
      <View
        accessibilityLabel={`Loading what is in ${room.name}`}
        accessibilityRole="progressbar"
        style={{ gap: theme.spacing.md }}
      >
        {[0, 1].map((index) => (
          <View
            key={index}
            style={[
              styles.skeleton,
              { backgroundColor: theme.colors.surfaceMuted, borderRadius: theme.radii.lg },
            ]}
          />
        ))}
      </View>
    );
  }

  if (load.status === 'failed') {
    const offline = isOffline(load.error);
    return (
      <View style={{ gap: theme.spacing.lg }}>
        <StatePanel
          actionLabel="Try again"
          description={
            offline
              ? 'Reconnect to load what is in this room.'
              : 'ProcureMate could not load what is in this room.'
          }
          onAction={() => {
            setLoad({ status: 'loading' });
            setLoadAttempt((attempt) => attempt + 1);
          }}
          title={offline ? "You're offline" : 'Could not load this room'}
          tone={offline ? 'offline' : 'error'}
        />
        <Button label="Skip this room" onPress={skipRoom} variant="quiet" />
      </View>
    );
  }

  if (load.lines.length === 0) {
    return (
      <View style={{ gap: theme.spacing.lg }}>
        <StatePanel
          description="Add items to this room from Track when you are ready. There is nothing to count here today."
          title="Nothing is stocked here yet"
        />
        <Button label="Skip this room" onPress={skipRoom} variant="quiet" />
      </View>
    );
  }

  const ignoredNote = ignoredCaptureNote(ignored);

  if (mode === 'review') {
    return (
      <View style={{ gap: theme.spacing.lg }}>
        <Text style={[theme.typography.title, { color: theme.colors.text }]}>
          Are these counts accurate?
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          Check the shelf before confirming. This saves a count for every item in this room.
        </Text>
        {load.lines.map((line) => (
          <View
            key={line.id}
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: theme.spacing.md,
              borderBottomWidth: 1,
              borderBottomColor: theme.colors.border,
              paddingVertical: theme.spacing.md,
            }}
          >
            <ProductImage name={line.name} sourceUrl={null} size={56} />
            <View style={{ flex: 1, gap: theme.spacing.xs }}>
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                {line.name}
              </Text>
              <Text
                style={[theme.typography.caption, { color: theme.colors.textMuted }]}
              >{`${line.quantityOnHand} ${line.unit ?? 'items'}`}</Text>
            </View>
          </View>
        ))}
        {failure !== null ? (
          <Text
            accessibilityRole="alert"
            style={[theme.typography.body, { color: theme.colors.critical }]}
          >
            {failure}
          </Text>
        ) : null}
        <Button
          label="Yes, counts are accurate"
          loading={saving}
          loadingLabel="Saving this room"
          onPress={() => void save()}
        />
        <Button
          label="No, edit counts"
          variant="secondary"
          disabled={saving || submitted}
          onPress={() => setMode('edit')}
        />
        <Button disabled={saving} label="Skip this room" variant="quiet" onPress={skipRoom} />
      </View>
    );
  }

  return (
    <View style={{ gap: theme.spacing.lg }}>
      <ScreenModal
        visible={resolvedReview !== null}
        animationType="slide"
        onRequestClose={() => setResolvedReview(null)}
      >
        <AppScreen>
          <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.md }}>
            <Text
              accessibilityRole="header"
              style={[theme.typography.title, { color: theme.colors.text }]}
            >
              Check the resolved items
            </Text>
            <Text style={[theme.typography.body, { color: theme.colors.text }]}>
              These are the saved items in {room.name}. Check each identity and counting unit before
              saving stock. No unit conversion is applied.
            </Text>
            {Object.entries(resolvedReview ?? {}).map(([sourceId, choice]) => (
              <Text key={sourceId} style={[theme.typography.body, { color: theme.colors.text }]}>
                {`${load.lines.find((line) => line.id === sourceId)?.name ?? 'Item'} → ${choice.name}: ${drafts[sourceId]} ${choice.unit}. ${choice.id === sourceId ? 'This is the original item; its count is retained.' : 'The original item will have 0. This replaces any existing count of the resolved item.'}`}
              </Text>
            ))}
            <Button
              label="Use these resolved items"
              onPress={() => {
                if (resolvedReview) setCorrections(resolvedReview);
                setResolvedReview(null);
              }}
            />
            <Button
              label="Choose different items"
              variant="secondary"
              onPress={() => setResolvedReview(null)}
            />
          </ScrollView>
        </AppScreen>
      </ScreenModal>
      {captureScope !== null && capturing ? (
        <ShelfCapture
          onCancel={() => setCapturing(false)}
          onRead={applyCapture}
          roomId={room.id}
          roomName={room.name}
          scope={captureScope}
        />
      ) : null}
      <Card>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          Tap a number to change it. Leave it as it is when the shelf matches.
        </Text>
        {ignoredNote !== null ? (
          <Text
            accessibilityLiveRegion="polite"
            style={[theme.typography.caption, { color: theme.colors.textMuted }]}
          >
            {ignoredNote}
          </Text>
        ) : null}
        <View style={[styles.lines, { marginTop: theme.spacing.md }]}>
          {load.lines.map((line) => {
            const replacement = corrections[line.id];
            const targetOf = correctionSourceByTarget.get(line.id);
            const draft = displayedDraft(line.id);
            const unchanged = draft === String(line.quantityOnHand);
            const cameraHint = fromCamera.has(line.id) ? 'From the camera — check it' : undefined;
            return (
              <View
                key={line.id}
                style={{
                  gap: theme.spacing.sm,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  borderRadius: theme.radii.lg,
                  padding: theme.spacing.lg,
                }}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.spacing.md }}>
                  <ProductImage name={replacement?.name ?? line.name} sourceUrl={null} size={64} />
                  <View style={{ flex: 1, gap: theme.spacing.xs }}>
                    <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                      Identified as
                    </Text>
                    <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                      {replacement?.name ?? line.name}
                    </Text>
                  </View>
                </View>
                <Input
                  accessibilityLabel={`${replacement?.name ?? line.name} count`}
                  editable={!saving && !submitted && targetOf === undefined}
                  error={isWholeCount(draft) ? undefined : 'Enter a whole number, 0 or more.'}
                  hint={cameraHint ?? (unchanged ? 'Unchanged' : undefined)}
                  keyboardType="number-pad"
                  label={replacement?.unit ?? line.unit ?? 'Count'}
                  onChangeText={(text) => {
                    setDrafts((current) => ({ ...current, [line.id]: text }));
                    setFromCamera((current) => {
                      if (!current.has(line.id)) return current;
                      const next = new Set(current);
                      next.delete(line.id);
                      return next;
                    });
                    setFailure(null);
                  }}
                  value={draft}
                />
                {replacement ? (
                  <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                    {`${line.name} → ${replacement.name}. ${line.name} will have 0; ${replacement.name} will have ${draft} ${replacement.unit}.`}
                  </Text>
                ) : null}
                {targetOf ? (
                  <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                    Updated by the item correction above.
                  </Text>
                ) : null}
                {captureScope && editingIdentity === line.id ? (
                  <>
                    <ItemIdentityPicker
                      scope={captureScope}
                      roomId={room.id}
                      currentUnit={line.unit ?? 'each'}
                      quantity={Number(draft)}
                      onCancel={() => {
                        setEditingIdentity(null);
                        setPendingIdentity(null);
                      }}
                      onPick={setPendingIdentity}
                    />
                    {pendingIdentity ? (
                      <>
                        <Text
                          style={[theme.typography.body, { color: theme.colors.text }]}
                        >{`Use ${pendingIdentity.name} for this stock? Saving will set ${line.name} to 0 and ${pendingIdentity.name} to ${draft} ${pendingIdentity.unit}. If it already has stock in this room, this replaces that count.`}</Text>
                        <Button
                          label="Keep this item correction"
                          onPress={() => {
                            setCorrections((current) => {
                              const next = { ...current };
                              if (pendingIdentity.id === line.id) delete next[line.id];
                              else next[line.id] = pendingIdentity;
                              return next;
                            });
                            setEditingIdentity(null);
                            setPendingIdentity(null);
                          }}
                        />
                      </>
                    ) : null}
                  </>
                ) : captureScope && !targetOf ? (
                  <Button
                    label="Change item"
                    accessibilityLabel={`Change item: ${line.name}`}
                    variant="quiet"
                    disabled={saving || submitted}
                    onPress={() => {
                      setEditingIdentity(line.id);
                      setPendingIdentity(null);
                    }}
                  />
                ) : null}
              </View>
            );
          })}
        </View>
      </Card>

      {captureScope !== null && !capturing ? (
        <Button
          accessibilityHint="Reads the shelf with the camera and fills in the numbers for you to check"
          disabled={saving || submitted}
          label="Capture shelf"
          onPress={() => setCapturing(true)}
          variant="secondary"
        />
      ) : null}

      {failure !== null ? (
        <Text
          accessibilityRole="alert"
          style={[theme.typography.body, { color: theme.colors.critical }]}
        >
          {failure}
        </Text>
      ) : null}

      <Button
        disabled={!allValid || editingIdentity !== null}
        label={Object.keys(corrections).length > 0 ? 'Save room changes' : 'Save this room'}
        loading={saving}
        loadingLabel="Saving this room"
        onPress={() => void save()}
      />
      {/* Disabled mid-save: skipping while a write is in flight used to fire a
          second advance when it resolved. */}
      <Button disabled={saving} label="Skip this room" onPress={skipRoom} variant="quiet" />
    </View>
  );
}

/** The finding, on screen before the person advances. Never behind a toast. */
function RoomCountSummary({
  isLastRoom,
  onAdvance,
  summary,
}: Readonly<{ isLastRoom: boolean; onAdvance: () => void; summary: RecountSummary }>) {
  const theme = useAppTheme();
  const differed = summary.lines.length;
  return (
    <View style={{ gap: theme.spacing.lg }}>
      <View
        accessibilityLiveRegion="polite"
        style={[
          styles.summary,
          {
            backgroundColor: theme.colors.surfaceMuted,
            borderColor: theme.colors.healthy,
            borderRadius: theme.radii.lg,
            gap: theme.spacing.md,
            padding: theme.spacing.lg,
          },
        ]}
      >
        <Text
          accessibilityRole="header"
          style={[theme.typography.title, { color: theme.colors.text }]}
        >
          {summary.headline}
        </Text>
        {summary.lines.map((line) => (
          <Text
            key={`${line.name}-${line.previous}-${line.counted}`}
            style={[theme.typography.body, { color: theme.colors.text }]}
          >
            {`${line.name} ${line.previous} → ${line.counted} (${formatSignedDelta(line.delta)})`}
          </Text>
        ))}
        <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
          {differed === 0
            ? 'Counted and saved. The shelves match what ProcureMate had.'
            : 'Every other line matched. The counts are updated.'}
        </Text>
      </View>
      <Button label={isLastRoom ? 'Done' : 'Next room'} onPress={onAdvance} />
    </View>
  );
}

function formatSignedDelta(delta: number): string {
  return delta < 0 ? `−${Math.abs(delta)}` : `+${delta}`;
}

const styles = StyleSheet.create({
  lines: {
    gap: 14,
  },
  skeleton: {
    height: 72,
  },
  summary: {
    borderWidth: 1,
  },
});
