import type {
  MobileReviewAddInput,
  MobileReviewAddOffer,
  MobileReviewDecision,
  MobileReviewItem,
  MobileReviewUnitSwitch,
} from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { parseQuantityInput } from '../../lib/forms/quantity';
import { buildReviewDecision, type ReviewEdit } from './review-edit';
import { StatusPill } from '../../components/ui/status-pill';
import { isApiProblem } from '../../lib/api/envelope';
import { setItemUnit } from '../../lib/api/inventory';
import { addReviewToRoom, loadReviewExtras } from '../../lib/api/review';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { notificationTimeLabel } from '../notifications/presentation';
import { AddToRoomPanel, UnitSwitchNote } from './camera-card-extras';
import { NameItemPicker } from './name-item-picker';
import {
  addedNotice,
  changeLabel,
  confidenceLabel,
  isAlreadyReviewed,
  rejectBody,
  reviewOffering,
} from './presentation';

const PHOTO_HEIGHT = 180;

/**
 * One camera record: the photo (or the question), where and when it was
 * captured, and its changes with the decisions a person can make. Every
 * control is behind `canDecide` (the `review_decision` capability); a
 * flag-off build reads the card and is told where deciding happens.
 *
 * `onDecide` resolves when the record is settled (approved, rejected, or
 * decided by someone else — the owner removes the card) and rejects when the
 * decision did not land, in which case the card stays and says so.
 *
 * A queued camera reading also reads its extras (`loadReviewExtras`): adding a
 * product the room does not list, and switching an item counted one at a time
 * to the camera's package. The server decides both by the web card's own rules;
 * a server without that route answers 404 and the card offers what it always
 * did. A landed add settles the record through `onSettled`, with what to say.
 */
export function ReviewCard({
  bootstrap,
  canDecide,
  item,
  onDecide,
  onOpenItem,
  onSettled,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  canDecide: boolean;
  item: MobileReviewItem;
  onDecide: (decision: MobileReviewDecision) => Promise<void>;
  /** Opens an item's own page; the unit switch's "No" leads there. */
  onOpenItem?: (itemId: string) => void;
  /** The record is done without a decision of this card's (an add): remove it. */
  onSettled: (notice: string) => Promise<void>;
}>) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [confirmingReject, setConfirmingReject] = useState(false);
  const [namingIndex, setNamingIndex] = useState<number | null>(null);
  const [editing, setEditing] = useState(false);
  const [edits, setEdits] = useState<Readonly<Record<number, ReviewEdit>>>({});
  const [names, setNames] = useState<Readonly<Record<number, string>>>({});
  // The add: open from the start when it leads the card, else behind its own
  // button; hidden once the server said it is already listed or not available.
  const [addToggled, setAddToggled] = useState<boolean | null>(null);
  const [addHidden, setAddHidden] = useState(false);
  // The server would not take the camera's own count: ask for the shelf count.
  const [countNeeded, setCountNeeded] = useState(false);
  const extrasQuery = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'review-extras',
      item.id,
    ),
    queryFn: ({ signal }) => loadReviewExtras(item.id, { signal }),
    enabled: canDecide && item.source === 'inference_result',
  });
  // Any failure, an older server's 404 included, offers nothing more.
  const extras = canDecide && item.source === 'inference_result' ? extrasQuery.data : undefined;
  const offer: MobileReviewAddOffer | null =
    extras?.add && !addHidden
      ? countNeeded
        ? { ...extras.add, ask: 'count_on_shelf', shelfCount: null }
        : extras.add
      : null;
  const addOpen = offer !== null && (addToggled ?? offer.primary);
  const unitSwitch = extras?.unitSwitch ?? null;
  const question = extras?.question ?? item.question;
  const decision = buildReviewDecision(item, edits);
  const offering = reviewOffering(item);
  const where = item.roomName ?? item.cameraLabel;
  const roomLabel = item.roomName?.trim() ? item.roomName.trim() : 'this room';

  const invalidate = (action: 'inventory' | 'review') =>
    Promise.all(
      mobileInvalidationPlan(
        { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
        action,
      ).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
    );

  /** Names an item for the record's one change, so confirming it is what is left. */
  function pickForChange(itemId: string, name: string) {
    const [change] = item.changes;
    if (item.changes.length !== 1 || change === undefined) return;
    setEdits({
      [change.changeIndex]: {
        itemId,
        quantity: Math.abs(change.quantity) || null,
        direction: change.direction,
      },
    });
    setNames({ [change.changeIndex]: name });
    setEditing(true);
  }

  async function decide(decision: MobileReviewDecision) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      await onDecide(decision);
    } catch (problem) {
      setNotice(decisionFailureMessage(problem));
    } finally {
      setBusy(false);
    }
  }

  /**
   * The add. Answers the server gives about the add itself are handled here;
   * any other failure is rethrown for the panel to say.
   */
  async function addToRoom(addOffer: MobileReviewAddOffer, input: MobileReviewAddInput) {
    if (busy) return;
    setBusy(true);
    try {
      await addAndAnswer(addOffer, input);
    } finally {
      setBusy(false);
    }
  }

  async function addAndAnswer(addOffer: MobileReviewAddOffer, input: MobileReviewAddInput) {
    setNotice(null);
    setInfo(null);
    let result;
    try {
      result = await addReviewToRoom({ id: item.id, input });
    } catch (problem) {
      if (isApiProblem(problem) && problem.kind === 'conflict' && problem.code === 'count_needed') {
        setCountNeeded(true);
        setInfo(problem.message);
        return;
      }
      if (isApiProblem(problem) && problem.kind === 'server' && problem.code === 'not_available') {
        setAddHidden(true);
        setInfo('Adding from the camera card is not available yet. Name the item instead.');
        return;
      }
      if (isAlreadyReviewed(problem)) {
        await onSettled('Someone else already decided that one.');
        return;
      }
      throw problem;
    }
    if (result.outcome === 'already_on_list') {
      setAddHidden(true);
      setInfo(result.message);
      // An older row is the product the camera missed: name it. A newer one
      // already holds this change, so nothing is picked.
      if (result.inventoryItemId && result.displayName && !result.addedAfterReading) {
        pickForChange(result.inventoryItemId, result.displayName);
      }
      return;
    }
    await invalidate('inventory');
    await onSettled(addedNotice(result, addOffer, item.roomName));
  }

  async function countInPackage(
    change: Extract<MobileReviewUnitSwitch, { kind: 'count_in_package' }>,
  ) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setInfo(null);
    try {
      await setItemUnit({ itemId: change.itemId, unit: change.packageType });
    } catch (problem) {
      setNotice(unitFailureMessage(problem, change.itemName));
      return;
    } finally {
      setBusy(false);
    }
    setInfo(`${change.itemName} is now counted in ${change.packageMany}. No count changed.`);
    pickForChange(change.itemId, change.itemName);
    await Promise.all([invalidate('inventory'), invalidate('review')]);
  }

  return (
    <Card>
      <View style={styles.card}>
        {item.imageUrl === null ? null : (
          <Image
            accessibilityLabel={`Camera photo of ${where}`}
            accessibilityRole="image"
            accessible
            resizeMode="cover"
            source={{ uri: item.imageUrl }}
            style={[styles.photo, { borderRadius: theme.radii.md }]}
          />
        )}
        {question === null ? null : (
          <Text
            accessibilityRole="header"
            style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
          >
            {question}
          </Text>
        )}
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {`${item.cameraLabel} · ${item.roomName ?? 'No room'} · ${notificationTimeLabel(item.capturedAt)}`}
        </Text>
        {item.imageUrl === null ? (
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            No review picture is available on this phone. Check the shelf or review on the facility
            computer before confirming an inventory change.
          </Text>
        ) : null}

        {info === null ? null : (
          <Text
            accessibilityLiveRegion="polite"
            style={[theme.typography.body, { color: theme.colors.text }]}
          >
            {info}
          </Text>
        )}
        {offer !== null && addOpen ? (
          <AddToRoomPanel
            // What the add asks can change (the server would not take the
            // camera's count): start the form over from the new offer.
            key={`${offer.ask}:${offer.shelfCount ?? ''}`}
            offer={offer}
            onAdd={(input) => addToRoom(offer, input)}
            roomName={item.roomName}
          />
        ) : null}
        {unitSwitch !== null && offering === 'changes' ? (
          <UnitSwitchNote
            disabled={busy}
            // The switch is an item edit, behind the phone's item-edit valve too.
            onCountInPackage={
              unitSwitch.kind === 'count_in_package' && bootstrap.capabilities.item_edit
                ? () => countInPackage(unitSwitch)
                : undefined
            }
            onOpenItem={onOpenItem ? () => onOpenItem(unitSwitch.itemId) : undefined}
            unitSwitch={unitSwitch}
          />
        ) : null}

        {offering === 'issues' ? (
          <View style={styles.section}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              This capture cannot change any counts
            </Text>
            {item.issues.map((issue) => (
              <Text
                key={issue}
                style={[theme.typography.body, { color: theme.colors.criticalText }]}
              >
                {issue}
              </Text>
            ))}
          </View>
        ) : (
          item.changes.map((change, index) => {
            const label = changeLabel(change);
            const confidence = confidenceLabel(change.confidence);
            const edit = edits[change.changeIndex];
            const selectedId = edit?.itemId ?? change.inventoryItemId ?? change.suggestedItemId;
            const draft: ReviewEdit = edit ?? {
              itemId: selectedId,
              quantity: Math.abs(change.quantity) || null,
              direction: change.direction,
            };
            const update = (patch: Partial<ReviewEdit>) =>
              setEdits((current) => ({ ...current, [change.changeIndex]: { ...draft, ...patch } }));
            return (
              <View key={change.changeIndex} style={styles.section}>
                <View style={styles.changeRow}>
                  <Text
                    style={[
                      theme.typography.bodyStrong,
                      styles.changeLabel,
                      { color: theme.colors.text },
                    ]}
                  >
                    {names[change.changeIndex]
                      ? `${names[change.changeIndex]} · ${draft.quantity ?? '?'} ${draft.direction === 'remove' ? 'taken' : 'added'}`
                      : label}
                  </Text>
                  <StatusPill kind={confidence.kind} label={confidence.label} />
                </View>
                {canDecide && editing ? (
                  <View style={styles.section}>
                    <Input
                      label="Quantity changed"
                      accessibilityLabel={`Quantity changed for ${change.itemName}`}
                      keyboardType="number-pad"
                      value={draft.quantity === null ? '' : String(draft.quantity)}
                      onChangeText={(text) => {
                        const parsed = parseQuantityInput(text);
                        update({ quantity: parsed.ok ? parsed.value : null });
                      }}
                    />
                    <View style={styles.changeRow}>
                      <Button
                        label="Taken"
                        selected={draft.direction === 'remove'}
                        onPress={() => update({ direction: 'remove' })}
                        variant="secondary"
                      />
                      <Button
                        label="Added"
                        selected={draft.direction === 'add'}
                        onPress={() => update({ direction: 'add' })}
                        variant="secondary"
                      />
                    </View>
                  </View>
                ) : null}
                {canDecide && (change.needsItemChoice || editing) ? (
                  namingIndex === index ? (
                    <NameItemPicker
                      bootstrap={bootstrap}
                      itemName={change.itemName}
                      needsDirection={change.direction === null}
                      onCancel={() => setNamingIndex(null)}
                      onPick={(inventoryItemId, direction, name) => {
                        update({
                          itemId: inventoryItemId,
                          direction: direction ?? draft.direction,
                        });
                        if (name)
                          setNames((current) => ({ ...current, [change.changeIndex]: name }));
                        setNamingIndex(null);
                        setEditing(true);
                      }}
                      roomId={item.roomId}
                    />
                  ) : (
                    <Button
                      accessibilityHint={label}
                      disabled={busy}
                      label={change.needsItemChoice ? 'Name the item' : 'Change item'}
                      onPress={() => setNamingIndex(index)}
                      variant="secondary"
                    />
                  )
                ) : null}
              </View>
            );
          })
        )}

        {canDecide && offering === 'changes' ? (
          <View style={styles.changeRow}>
            {decision !== null ? (
              <Button
                disabled={busy}
                label="Confirm"
                loadingLabel="Confirming"
                onPress={() => decide(decision)}
              />
            ) : null}
            {!editing ? (
              <Button
                disabled={busy}
                label="Edit"
                onPress={() => setEditing(true)}
                variant="secondary"
              />
            ) : (
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                Confirm saves every change in this record. Nothing is applied while you edit.
              </Text>
            )}
          </View>
        ) : null}

        {offer !== null && !addOpen ? (
          // The add as a second choice: the camera could not tell which item,
          // or an item of the room has the very name it read.
          <Button
            disabled={busy}
            label={`Not tracked yet? Add it to ${roomLabel}`}
            onPress={() => setAddToggled(true)}
            variant="secondary"
          />
        ) : null}

        {!canDecide ? (
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Deciding happens on the web for now.
          </Text>
        ) : confirmingReject ? (
          <View style={styles.section}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              Close this without changing any counts?
            </Text>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {"The camera's suggestion is dropped and stock stays as it is."}
            </Text>
            <Button
              disabled={busy}
              label="Yes, dismiss"
              loadingLabel="Closing"
              onPress={() => decide(rejectBody())}
              variant="danger"
            />
            <Button
              disabled={busy}
              label="Keep it open"
              onPress={() => setConfirmingReject(false)}
              variant="quiet"
            />
          </View>
        ) : (
          <Button
            disabled={busy}
            label="Dismiss"
            onPress={() => setConfirmingReject(true)}
            variant="quiet"
          />
        )}

        {notice === null ? null : (
          <Text
            accessibilityRole="alert"
            style={[theme.typography.body, { color: theme.colors.critical }]}
          >
            {notice}
          </Text>
        )}
      </View>
    </Card>
  );
}

function decisionFailureMessage(problem: unknown): string {
  if (isApiProblem(problem)) {
    if (problem.kind === 'offline') {
      return "You're offline. Connect to the internet to decide this.";
    }
    if (problem.kind === 'not_found') {
      // The card sits in a screen with no pull-to-refresh; the list has it.
      return "This change is no longer waiting. Go back to the list to see what's left.";
    }
    if (problem.kind === 'forbidden') return "You can't decide this one. Ask an administrator.";
    // The RPC refused this decision and nothing was applied. The server
    // (PLAIN_REFUSALS in apps/web/lib/review/decide.ts) already turned its
    // reason into what to do next ("The room’s count is lower than what was
    // taken. Count the item now…"), so relay that sentence as-is — never read
    // the message here — rather than a "try again" that would fail the same way.
    if (problem.kind === 'conflict') return problem.message;
  }
  return 'Could not save that decision. Try again.';
}

function unitFailureMessage(problem: unknown, itemName: string): string {
  if (isApiProblem(problem)) {
    if (problem.kind === 'offline') {
      return "You're offline. Connect to the internet to change how it is counted.";
    }
    if (problem.kind === 'forbidden') {
      return `You can't change how ${itemName} is counted. Ask an administrator.`;
    }
    if (problem.kind === 'conflict' || problem.kind === 'validation') return problem.message;
  }
  return `Could not change how ${itemName} is counted.`;
}

const styles = StyleSheet.create({
  card: { gap: 12 },
  changeLabel: { flexShrink: 1 },
  changeRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    justifyContent: 'space-between',
  },
  photo: {
    height: PHOTO_HEIGHT,
    width: '100%',
  },
  section: { gap: 8 },
});
