import type { MobileItemCreateResult, MobileScanCommitReceipt } from '@procuremate/shared-types';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { ProductImage } from '../../components/ui/product-image';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import { StatusPill } from '../../components/ui/status-pill';
import { parseQuantityInput } from '../../lib/forms/quantity';
import { useAppTheme } from '../../theme/use-app-theme';
import {
  addableLines,
  captureStatusLabel,
  commitLines,
  isRetryableCapture,
  unmatchedCount,
  type ScanReviewItem,
} from './presentation';

export function ReviewList({
  added,
  canAddNew,
  canCommit,
  committed,
  items,
  onAddNew,
  onClear,
  onQuantityChange,
  onChangeItem,
  onRemoveReading,
  onSave,
  remaining,
  saving,
  editing,
  countAttempted,
  onEdit,
}: Readonly<{
  editing: boolean;
  countAttempted: boolean;
  onEdit: () => void;
  added: MobileItemCreateResult | null;
  canAddNew: boolean;
  canCommit: boolean;
  committed: MobileScanCommitReceipt | null;
  items: readonly ScanReviewItem[];
  onAddNew: () => void;
  onClear: () => void;
  onChangeItem: (key: string) => void;
  onRemoveReading: (key: string) => void;
  onQuantityChange: (key: string, quantity: number | null) => void;
  onSave: () => void;
  remaining: number;
  saving: boolean;
}>) {
  const theme = useAppTheme();
  const saveable = commitLines(items).length;
  const unmatched = unmatchedCount(items);
  const addable = addableLines(items).length;

  // Saved: say what actually changed, not just "done". Confirming a line that was
  // already right is a real outcome and writes nothing, so the two numbers differ.
  if (committed !== null) {
    const changed = committed.applied.length;
    return (
      <Card>
        <StatePanel
          description={
            changed === 0
              ? `All ${committed.line_count} counted item${committed.line_count === 1 ? '' : 's'} already matched what was on record. Nothing needed changing.`
              : `${changed} count${changed === 1 ? '' : 's'} updated out of ${committed.line_count} confirmed.`
          }
          title="Count saved"
          tone="success"
        />
        <Button label="Scan another shelf" onPress={onClear} variant="primary" />
      </Card>
    );
  }

  return (
    <Card>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        {remaining === 0
          ? `${items.length} item${items.length === 1 ? '' : 's'} read`
          : `${remaining} still need a count`}
      </Text>

      {items.map((item) =>
        editing ? (
          <View key={item.key}>
            <ReviewRow
              item={item}
              onQuantityChange={onQuantityChange}
              disabled={saving || countAttempted}
            />
            <Button
              disabled={saving || countAttempted}
              label={`Remove reading: ${item.name}`}
              onPress={() => onRemoveReading(item.key)}
              variant="quiet"
            />
            <Button
              disabled={saving || countAttempted}
              label={`Change item: ${item.name}`}
              onPress={() => onChangeItem(item.key)}
              variant="quiet"
            />
          </View>
        ) : (
          <View
            key={item.key}
            style={[styles.detectedRow, { borderBottomColor: theme.colors.border }]}
          >
            <ProductImage name={item.name} sourceUrl={null} size={64} />
            <View style={styles.detectedCopy}>
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                {item.name}
              </Text>
              <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                {item.quantity === null
                  ? 'Needs a count'
                  : `${item.quantity} ${item.unit} detected`}
              </Text>
            </View>
          </View>
        ),
      )}

      {!editing && !countAttempted ? (
        <Button label="Edit counts" onPress={onEdit} variant="primary" />
      ) : null}
      {added !== null ? (
        <StatePanel
          description={`${added.lines_applied} item${added.lines_applied === 1 ? '' : 's'} matched. Check the names and units shown above, then save the counts. Existing stock will be replaced by your confirmed count; nothing has been added to it.`}
          title="Check matched items"
          tone="empty"
        />
      ) : null}

      {unmatched > 0 ? (
        <StatePanel
          description={
            canAddNew
              ? `${unmatched} item${unmatched === 1 ? ' is' : 's are'} not tracked in this room yet. ${addable > 0 ? 'Match the name first, then check its actual identity and unit before saving stock.' : 'Give ' + (unmatched === 1 ? 'it' : 'them') + ' a count to add ' + (unmatched === 1 ? 'it' : 'them') + ' to this room.'}`
              : `${unmatched} item${unmatched === 1 ? ' is' : 's are'} not tracked in this room yet, so ${unmatched === 1 ? 'it' : 'they'} cannot be counted here.`
          }
          title={`${unmatched} new item${unmatched === 1 ? '' : 's'} read`}
          tone="empty"
        />
      ) : null}
      {canAddNew && addable > 0 ? (
        <Button
          disabled={saving}
          label={saving ? 'Matching…' : `Match ${addable} new item${addable === 1 ? '' : 's'}`}
          onPress={onAddNew}
          variant="secondary"
        />
      ) : null}

      {/*
        The valve the client reads: with count-saving switched off the button
        disappears and the panel says so, instead of every press landing in
        the server's 403 (and stranding queued retries behind it).
      */}
      {addable > 0 && saveable > 0 ? (
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          Match the new items first, then save all confirmed counts together.
        </Text>
      ) : null}
      {countAttempted ? (
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          This save may already have updated stock. Retry the same counts to recover its result.
          Closing does not undo it.
        </Text>
      ) : null}
      {canCommit ? (
        <Button
          disabled={saveable === 0 || saving || unmatched > 0 || remaining > 0}
          label={saving ? 'Saving…' : `Save ${saveable} count${saveable === 1 ? '' : 's'}`}
          onPress={onSave}
          variant="primary"
        />
      ) : (
        <StatePanel
          description="Saving counts is switched off for this workspace right now. The reading stays on screen."
          title="Saving is off"
          tone="empty"
        />
      )}
      <Button
        disabled={saving}
        label={countAttempted ? 'Close this reading' : 'Discard this reading'}
        onPress={onClear}
        variant="secondary"
      />
    </Card>
  );
}

function ReviewRow({
  item,
  onQuantityChange,
  disabled,
}: Readonly<{
  disabled: boolean;
  item: {
    key: string;
    name: string;
    quantity: number | null;
    unit: string;
    countConfidence: 'high' | 'low';
    suggestion: ScanReviewItem['suggestion'];
  };
  onQuantityChange: (key: string, quantity: number | null) => void;
}>) {
  const theme = useAppTheme();
  const [draft, setDraft] = useState(item.quantity === null ? '' : String(item.quantity));
  const parsed = parseQuantityInput(draft);

  return (
    <View style={styles.reviewRow}>
      <View style={styles.reviewHeading}>
        <Text style={[theme.typography.body, { color: theme.colors.text }]}>{item.name}</Text>
        {item.suggestion === null ? <StatusPill kind="neutral" label="New here" /> : null}
        {item.countConfidence === 'low' ? <StatusPill kind="review" label="Check count" /> : null}
      </View>
      <Input
        editable={!disabled}
        accessibilityLabel={`Count for ${item.name}`}
        error={draft === '' || parsed.ok ? undefined : parsed.reason}
        hint={item.quantity === null ? 'The photo could not establish a count' : item.unit}
        keyboardType="number-pad"
        label="Count"
        onChangeText={(next) => {
          setDraft(next);
          const value = parseQuantityInput(next);
          onQuantityChange(item.key, value.ok ? value.value : null);
        }}
        value={draft}
      />
    </View>
  );
}

export function QueuePanel({
  onDiscard,
  onRetry,
  records,
}: Readonly<{
  onDiscard: (id: string) => void;
  onRetry: (id: string) => void;
  records: readonly {
    id: string;
    status:
      | 'pending'
      | 'uploading'
      | 'retry_wait'
      | 'failed'
      | 'uploaded_cleanup_pending'
      | 'uploaded_pending_analysis'
      | 'cleanup_pending';
    attempts: number;
    confirmedCount?: unknown;
  }[];
}>) {
  const theme = useAppTheme();
  if (records.length === 0) return null;

  return (
    <Card>
      <Text style={[theme.typography.title, { color: theme.colors.text }]}>Captures</Text>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        Captures stay here until reviewed. A saved count may already have updated stock; retry to
        recover its result.
      </Text>
      {records.map((record) => (
        <View key={record.id} style={styles.queueRow}>
          <Text style={[theme.typography.body, { color: theme.colors.text }]}>
            {record.confirmedCount && record.status !== 'cleanup_pending'
              ? 'Count save awaiting confirmation'
              : captureStatusLabel(record.status)}
          </Text>
          <View style={styles.queueActions}>
            {isRetryableCapture(record as never) ||
            record.status === 'uploaded_pending_analysis' ? (
              <Button
                label={
                  record.confirmedCount
                    ? 'Retry saved count'
                    : record.status === 'uploaded_pending_analysis'
                      ? 'Read capture'
                      : 'Retry'
                }
                onPress={() => onRetry(record.id)}
                variant="secondary"
              />
            ) : null}
            <Button
              disabled={record.status === 'cleanup_pending'}
              label={record.confirmedCount ? 'Close without undo' : 'Discard'}
              onPress={() => onDiscard(record.id)}
              variant="quiet"
            />
          </View>
        </View>
      ))}
    </Card>
  );
}

const styles = StyleSheet.create({
  detectedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  detectedCopy: { flex: 1, minWidth: 0, gap: 4 },
  queueActions: {
    flexDirection: 'row',
    gap: 8,
  },
  queueRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  reviewHeading: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'space-between',
  },
  reviewRow: {
    gap: 8,
  },
});
