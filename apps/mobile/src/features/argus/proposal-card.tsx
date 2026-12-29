import type {
  ActionEditableNumber,
  ChatMessagePayload,
  ChatProposalEdits,
  FileAction,
  UserRole,
  WriteProposal,
} from '@procuremate/shared-types';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { StatusPill } from '../../components/ui/status-pill';
import { useAppTheme } from '../../theme/use-app-theme';
import {
  availableFileActions,
  chooseFileAction,
  FILE_ACTION_LABELS,
  fileSelectionNeedsRoom,
  isProposalAllowedForRole,
  resolvedProposalRows,
  isProposalStructurallyActionable,
  normalizeFileSelection,
  proposalPresentation,
  type ArgusProposalRow,
} from './proposal-presentation';

export type ArgusProposalReceipt = Extract<ChatMessagePayload, { kind: 'receipt' }>;

export type ArgusProposalConfirmInput = Readonly<{
  edits?: ChatProposalEdits;
  roomId?: string | null;
  selectedActions?: FileAction[];
}>;

export type ArgusProposalRoom = Readonly<{
  buildingName: string;
  id: string;
  name: string;
}>;

export type ArgusProposalCardProps = Readonly<{
  busy?: boolean;
  canManageLocations?: boolean;
  messageId: string;
  onCancel: (messageId: string) => void | Promise<void>;
  onConfirm: (
    messageId: string,
    proposal: WriteProposal,
    input: ArgusProposalConfirmInput,
  ) => void | Promise<void>;
  onPrepareAgain?: (prompt: string) => void;
  operation?: 'confirm' | 'cancel' | null;
  proposal: WriteProposal;
  receipt?: ArgusProposalReceipt | null;
  /** The receipt row's sentence — shown on a confirmed action card, where it is
   *  the only place the outcome (a checked-in count, an invite's fallback link)
   *  is written down. */
  receiptText?: string | null;
  role: UserRole;
  rooms: readonly ArgusProposalRoom[];
  roomsError?: boolean;
  roomsLoading?: boolean;
}>;

export function ArgusProposalCard(props: ArgusProposalCardProps) {
  const theme = useAppTheme();
  const matchingReceipt = props.receipt?.proposalRef === props.messageId ? props.receipt : null;
  return (
    <Card accessibilityLabel={`Argus action: ${proposalPresentation(props.proposal).title}`}>
      <View style={[styles.decisionRail, { borderLeftColor: theme.colors.aqua }]}>
        <ProposalHeader proposal={props.proposal} />
        {matchingReceipt === null ? (
          <PendingProposalCard key={props.messageId} {...props} />
        ) : (
          <ResolvedProposal
            busy={props.busy ?? false}
            onPrepareAgain={props.onPrepareAgain}
            proposal={props.proposal}
            receipt={matchingReceipt}
            receiptText={props.receiptText ?? null}
            role={props.role}
          />
        )}
      </View>
    </Card>
  );
}

function ProposalHeader({ proposal }: Readonly<{ proposal: WriteProposal }>) {
  const theme = useAppTheme();
  return (
    <View style={styles.header}>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        ARGUS ACTION
      </Text>
      <Text
        accessibilityRole="header"
        style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
      >
        {proposalPresentation(proposal).title}
      </Text>
    </View>
  );
}

function PendingProposalCard(props: ArgusProposalCardProps) {
  const {
    busy = false,
    canManageLocations = false,
    messageId,
    onCancel,
    onConfirm,
    operation = null,
    proposal,
    role,
    rooms,
    roomsError = false,
    roomsLoading = false,
  } = props;
  const theme = useAppTheme();
  const [edits, setEdits] = useState<ChatProposalEdits | null | undefined>(() =>
    hasInvalidInitialEdit(proposal) ? null : undefined,
  );
  const [roomId, setRoomId] = useState<string | null>(null);
  const actionable = isProposalStructurallyActionable(proposal);
  const roleAllowed = isProposalAllowedForRole(proposal, role);

  if (!actionable) {
    return (
      <View style={styles.sectionGap}>
        <ProposalRows rows={proposalPresentation(proposal).rows} />
        <StatusPill kind="neutral" label="Nothing to apply from this saved suggestion." />
      </View>
    );
  }

  if (proposal.tool === 'file-intake') {
    return <FileIntakeControls {...props} proposal={proposal} />;
  }

  const needsRoom = proposal.tool === 'add-inventory' && proposal.roomId === null;
  const invalidEdit = edits === null;
  const missingRoom = needsRoom && !rooms.some((room) => room.id === roomId);
  const disabled = busy || invalidEdit || missingRoom || !roleAllowed;
  const presentation = proposalPresentation(proposal);

  return (
    <View style={styles.sectionGap}>
      <ProposalBody
        busy={busy || !roleAllowed}
        onEdits={setEdits}
        proposal={proposal}
        rows={presentation.rows}
      />
      {needsRoom ? (
        <RoomSelector
          error={roomsError}
          label="Which room do these items go in?"
          loading={roomsLoading}
          onChange={setRoomId}
          canManageLocations={canManageLocations}
          role={role}
          rooms={rooms}
          value={roomId}
        />
      ) : null}
      {!roleAllowed ? (
        <Text style={[theme.typography.caption, { color: theme.colors.lowText }]}>
          A manager or owner must start this action in their own Argus conversation.
        </Text>
      ) : null}
      <ActionButtons
        busy={busy}
        confirmDisabled={disabled}
        onCancel={() => onCancel(messageId)}
        onConfirm={() =>
          onConfirm(messageId, proposal, compactConfirmInput(edits, needsRoom ? roomId : null))
        }
        operation={operation}
      />
    </View>
  );
}

function ResolvedProposal({
  busy,
  onPrepareAgain,
  proposal,
  receipt,
  receiptText,
  role,
}: Readonly<{
  busy: boolean;
  onPrepareAgain?: (prompt: string) => void;
  proposal: WriteProposal;
  receipt: ArgusProposalReceipt;
  receiptText: string | null;
  role: UserRole;
}>) {
  const theme = useAppTheme();
  const permissionFailure = receipt.status === 'failed' && receipt.error === 'permission denied';
  const sentence = actionReceiptSentence(receipt, proposal, receiptText);
  return (
    <View style={styles.sectionGap}>
      <ProposalRows rows={resolvedProposalRows(proposal)} />
      {/* Only a sentence with a check mark claims a write; one without (a
          confirm that found nothing to change) stands alone, with no healthy
          "Confirmed" pill contradicting it. */}
      {sentence !== null && !sentence.startsWith('✓') ? null : (
        <StatusPill kind={receiptKind(receipt)} label={receiptLabel(receipt)} />
      )}
      {sentence === null ? null : (
        // Selectable: an invite's fallback link is the only way to reach the
        // invitee when the email did not go out, so it has to be copyable.
        <Text selectable style={[theme.typography.body, { color: theme.colors.text }]}>
          {sentence.replace(/^✓\s*/, '')}
        </Text>
      )}
      {receipt.status !== 'failed' ? null : (
        <>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {permissionFailure
              ? role === 'staff'
                ? 'Nothing changed. Ask a manager to start this action in their own Argus conversation.'
                : 'Nothing changed. Ask the workspace owner to review your access.'
              : 'Nothing changed. Ask Argus to prepare a fresh action before trying again.'}
          </Text>
          {permissionFailure || onPrepareAgain === undefined ? null : (
            <Button
              disabled={busy}
              label="Prepare again"
              onPress={() =>
                onPrepareAgain(
                  `Please prepare this action again: ${proposalPresentation(proposal).title}.`,
                )
              }
              variant="secondary"
            />
          )}
        </>
      )}
    </View>
  );
}

function ProposalBody({
  busy,
  onEdits,
  proposal,
  rows,
}: Readonly<{
  busy: boolean;
  onEdits: (edits: ChatProposalEdits | null | undefined) => void;
  proposal: WriteProposal;
  rows: readonly ArgusProposalRow[];
}>) {
  if (proposal.tool === 'adjust-quantity') {
    return (
      <View style={styles.sectionGap}>
        <ProposalNumberField
          disabled={busy}
          error="Enter a nonzero whole number."
          initialValue={proposal.delta}
          label={`Change ${proposal.itemName} by`}
          validate={(value) => Number.isInteger(value) && value !== 0}
          onChange={(value) =>
            onEdits(value === null ? null : { tool: 'adjust-quantity', delta: value })
          }
        />
        <ProposalRows rows={rows.filter((row) => row.label === 'Reason')} />
      </View>
    );
  }
  if (proposal.tool === 'move-stock') {
    return (
      <View style={styles.sectionGap}>
        <ProposalRows rows={rows.filter((row) => row.label === 'Route')} />
        <ProposalNumberField
          disabled={busy}
          error="Enter at least one whole unit."
          initialValue={proposal.quantity}
          label={`Units of ${proposal.itemName} to move`}
          validate={(value) => Number.isInteger(value) && value > 0}
          onChange={(value) =>
            onEdits(value === null ? null : { tool: 'move-stock', quantity: value })
          }
        />
      </View>
    );
  }
  if (proposal.tool === 'add-inventory') {
    return <AddInventoryEditor disabled={busy} onEdits={onEdits} proposal={proposal} />;
  }
  if (proposal.tool === 'action' && proposal.numbers !== undefined && proposal.numbers.length > 0) {
    return (
      <ActionNumbersEditor
        disabled={busy}
        numbers={proposal.numbers}
        onEdits={onEdits}
        rows={rows}
      />
    );
  }
  return <ProposalRows rows={rows} />;
}

/**
 * The generic action card's editable numbers. Every declared number is sent back,
 * changed or not, so the server applies one complete correction rather than a
 * diff it would have to merge; `min` mirrors the server's own bound so a value it
 * would reject never leaves the phone.
 */
function ActionNumbersEditor({
  disabled,
  numbers,
  onEdits,
  rows,
}: Readonly<{
  disabled: boolean;
  numbers: readonly ActionEditableNumber[];
  onEdits: (edits: ChatProposalEdits | null | undefined) => void;
  rows: readonly ArgusProposalRow[];
}>) {
  // A staged value the server would itself reject seeds as invalid, the way
  // AddInventoryEditor treats a persisted non-whole quantity: its field shows
  // the error, so a sibling edit must not carry the bad value back in the
  // envelope behind an enabled Confirm.
  const [values, setValues] = useState<Record<string, number | null>>(() =>
    Object.fromEntries(
      numbers.map((number) => [
        number.key,
        meetsNumberBound(number, number.value) ? number.value : null,
      ]),
    ),
  );

  const updateValue = (key: string, value: number | null): void => {
    const next = { ...values, [key]: value };
    setValues(next);
    onEdits(
      Object.values(next).some((candidate) => candidate === null)
        ? null
        : { tool: 'action', numbers: next as Record<string, number> },
    );
  };

  return (
    <View style={styles.sectionGap}>
      <ProposalRows rows={rows} />
      {numbers.map((number) => (
        <ProposalNumberField
          disabled={disabled}
          error={`Enter a whole number${number.min === undefined ? '' : ` of at least ${number.min}`}.`}
          initialValue={number.value}
          key={number.key}
          label={number.label}
          validate={(value) => meetsNumberBound(number, value)}
          onChange={(value) => updateValue(number.key, value)}
        />
      ))}
    </View>
  );
}

function AddInventoryEditor({
  disabled,
  onEdits,
  proposal,
}: Readonly<{
  disabled: boolean;
  onEdits: (edits: ChatProposalEdits | null | undefined) => void;
  proposal: Extract<WriteProposal, { tool: 'add-inventory' }>;
}>) {
  const theme = useAppTheme();
  const [quantities, setQuantities] = useState<(number | null)[]>(() =>
    proposal.items.map((item) =>
      Number.isInteger(item.quantity) && item.quantity >= 0 ? item.quantity : null,
    ),
  );

  const updateQuantity = (index: number, value: number | null): void => {
    const next = quantities.map((quantity, currentIndex) =>
      currentIndex === index ? value : quantity,
    );
    setQuantities(next);
    onEdits(
      next.some((quantity) => quantity === null)
        ? null
        : { tool: 'add-inventory', quantities: next as number[] },
    );
  };

  return (
    <View style={styles.sectionGap}>
      {proposal.items.map((item, index) => (
        <View key={`${item.name}-${index}`} style={styles.itemEditor}>
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            {item.name}
          </Text>
          <View style={styles.quantityRow}>
            <View style={styles.quantityInput}>
              <ProposalNumberField
                disabled={disabled}
                error="Enter a whole number, zero or more."
                initialValue={item.quantity}
                label={`Quantity of ${item.name}`}
                validate={(value) => Number.isInteger(value) && value >= 0}
                onChange={(value) => updateQuantity(index, value)}
              />
            </View>
            <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
              {item.unit}
            </Text>
          </View>
        </View>
      ))}
    </View>
  );
}

function ProposalNumberField({
  disabled,
  error,
  initialValue,
  label,
  onChange,
  validate,
}: Readonly<{
  disabled: boolean;
  error: string;
  initialValue: number;
  label: string;
  onChange: (value: number | null) => void;
  validate: (value: number) => boolean;
}>) {
  const theme = useAppTheme();
  const [text, setText] = useState(String(initialValue));
  const parsed = parseWholeNumber(text, validate);
  return (
    <View style={styles.field}>
      <Text style={[theme.typography.caption, { color: theme.colors.text }]}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        editable={!disabled}
        keyboardType="numbers-and-punctuation"
        onChangeText={(value) => {
          setText(value);
          onChange(parseWholeNumber(value, validate));
        }}
        selectTextOnFocus
        style={[
          styles.numberInput,
          theme.typography.body,
          {
            backgroundColor: theme.colors.surface,
            borderColor: parsed === null ? theme.colors.critical : theme.colors.border,
            color: theme.colors.text,
          },
        ]}
        value={text}
      />
      {parsed === null ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[theme.typography.caption, { color: theme.colors.criticalText }]}
        >
          {error}
        </Text>
      ) : null}
    </View>
  );
}

function FileIntakeControls(
  props: ArgusProposalCardProps & {
    proposal: Extract<WriteProposal, { tool: 'file-intake' }>;
  },
) {
  const {
    busy = false,
    canManageLocations = false,
    messageId,
    onCancel,
    onConfirm,
    operation = null,
    proposal,
    role,
    rooms,
    roomsError = false,
    roomsLoading = false,
  } = props;
  const theme = useAppTheme();
  const availableActions = availableFileActions(proposal);
  const [selectedActions, setSelectedActions] = useState<FileAction[]>(() =>
    normalizeFileSelection(proposal.suggested, availableActions),
  );
  const [roomId, setRoomId] = useState<string | null>(null);
  const roleAllowed = isProposalAllowedForRole(proposal, role);
  const needsRoom = fileSelectionNeedsRoom(proposal, selectedActions);
  const missingRoom = needsRoom && !rooms.some((room) => room.id === roomId);
  const disabled = busy || !roleAllowed || selectedActions.length === 0 || missingRoom;

  return (
    <View style={styles.sectionGap}>
      <ProposalRows rows={proposalPresentation(proposal).rows} />
      <View accessibilityLabel="Available file actions" style={styles.fileActions}>
        {availableActions.map((action) => {
          const selected = selectedActions.includes(action);
          const actionDisabled =
            busy || (action === 'add-inventory' && selectedActions.includes('save-receipt'));
          return (
            <Pressable
              accessibilityLabel={FILE_ACTION_LABELS[action]}
              accessibilityRole="button"
              accessibilityState={{ disabled: actionDisabled, selected }}
              disabled={actionDisabled}
              key={action}
              onPress={() =>
                setSelectedActions((current) => chooseFileAction(current, action, availableActions))
              }
              style={({ pressed }) => [
                styles.fileAction,
                {
                  backgroundColor: selected ? theme.colors.aquaSoft : theme.colors.surface,
                  borderColor: selected ? theme.colors.aqua : theme.colors.border,
                  opacity: actionDisabled ? 0.54 : pressed ? 0.82 : 1,
                },
              ]}
            >
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                {FILE_ACTION_LABELS[action]}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {selectedActions.includes('save-receipt') && needsRoom ? (
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          Saving a receipt also adds its detected items to inventory.
        </Text>
      ) : null}
      {needsRoom ? (
        <RoomSelector
          error={roomsError}
          label="Which room do these items go in?"
          loading={roomsLoading}
          onChange={setRoomId}
          canManageLocations={canManageLocations}
          role={role}
          rooms={rooms}
          value={roomId}
        />
      ) : null}
      <ActionButtons
        busy={busy}
        confirmDisabled={disabled}
        onCancel={() => onCancel(messageId)}
        onConfirm={() =>
          onConfirm(messageId, proposal, {
            ...(needsRoom ? { roomId } : {}),
            selectedActions,
          })
        }
        operation={operation}
      />
    </View>
  );
}

function RoomSelector({
  canManageLocations,
  error,
  label,
  loading,
  onChange,
  rooms,
  role,
  value,
}: Readonly<{
  canManageLocations: boolean;
  error: boolean;
  label: string;
  loading: boolean;
  onChange: (roomId: string) => void;
  rooms: readonly ArgusProposalRoom[];
  role: UserRole;
  value: string | null;
}>) {
  const theme = useAppTheme();
  return (
    <View style={styles.sectionGap}>
      <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>{label}</Text>
      {loading ? (
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          Loading rooms…
        </Text>
      ) : error ? (
        <Text style={[theme.typography.caption, { color: theme.colors.lowText }]}>
          Rooms could not load. Try again above.
        </Text>
      ) : rooms.length === 0 ? (
        <Text style={[theme.typography.caption, { color: theme.colors.lowText }]}>
          {emptyRoomsMessage(role, canManageLocations)}
        </Text>
      ) : (
        <View style={styles.roomList}>
          {rooms.map((room) => {
            const selected = value === room.id;
            const roomLabel = `${room.name} · ${room.buildingName}`;
            return (
              <Pressable
                accessibilityLabel={roomLabel}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                key={room.id}
                onPress={() => onChange(room.id)}
                style={({ pressed }) => [
                  styles.room,
                  {
                    backgroundColor: selected ? theme.colors.aquaSoft : theme.colors.surface,
                    borderColor: selected ? theme.colors.aqua : theme.colors.border,
                    opacity: pressed ? 0.82 : 1,
                  },
                ]}
              >
                <Text style={[theme.typography.body, { color: theme.colors.text }]}>
                  {roomLabel}
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}
    </View>
  );
}

function emptyRoomsMessage(role: UserRole, canManageLocations: boolean): string {
  if (role === 'staff') {
    return 'No rooms are available. Ask a manager or owner to add one, then return here.';
  }
  if (canManageLocations) {
    return 'No rooms are available. Open More and choose “Manage locations on the web” to add one, then return here.';
  }
  return role === 'owner'
    ? 'No rooms are available. Add one in ProcureMate on the web, then return here.'
    : 'No rooms are available. Ask the workspace owner to add one, then return here.';
}

function ProposalRows({ rows }: Readonly<{ rows: readonly ArgusProposalRow[] }>) {
  const theme = useAppTheme();
  return (
    <View style={styles.rows}>
      {rows.map((row, index) => (
        <View key={`${row.label}-${index}`} style={styles.row}>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {row.label}
          </Text>
          <Text
            style={[theme.typography.bodyStrong, styles.rowValue, { color: theme.colors.text }]}
          >
            {row.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

function ActionButtons({
  busy,
  confirmDisabled,
  onCancel,
  onConfirm,
  operation,
}: Readonly<{
  busy: boolean;
  confirmDisabled: boolean;
  onCancel: () => void | Promise<void>;
  onConfirm: () => void | Promise<void>;
  operation: 'confirm' | 'cancel' | null;
}>) {
  return (
    <View style={styles.actions}>
      <View style={styles.actionButton}>
        <Button
          disabled={confirmDisabled}
          label="Confirm"
          loading={operation === 'confirm'}
          loadingLabel="Confirming"
          onPress={onConfirm}
        />
      </View>
      <View style={styles.actionButton}>
        <Button
          disabled={busy && operation !== 'cancel'}
          label="Cancel"
          loading={operation === 'cancel'}
          loadingLabel="Cancelling"
          onPress={onCancel}
          variant="quiet"
        />
      </View>
    </View>
  );
}

function compactConfirmInput(
  edits: ChatProposalEdits | null | undefined,
  roomId: string | null,
): ArgusProposalConfirmInput {
  return {
    ...(edits === undefined || edits === null ? {} : { edits }),
    ...(roomId === null ? {} : { roomId }),
  };
}

function hasInvalidInitialEdit(proposal: WriteProposal): boolean {
  return (
    proposal.tool === 'add-inventory' &&
    !proposal.items.every((item) => Number.isInteger(item.quantity) && item.quantity >= 0)
  );
}

function meetsNumberBound(number: ActionEditableNumber, value: number): boolean {
  return Number.isInteger(value) && (number.min === undefined || value >= number.min);
}

function parseWholeNumber(text: string, validate: (value: number) => boolean): number | null {
  if (text.trim().length === 0) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) && validate(parsed) ? parsed : null;
}

function receiptKind(receipt: ArgusProposalReceipt): 'healthy' | 'neutral' | 'critical' {
  switch (receipt.status) {
    case 'confirmed':
      return 'healthy';
    case 'cancelled':
      return 'neutral';
    case 'failed':
      return 'critical';
  }
}

// The confirm route's stand-in receipt content until the action's own sentence
// is patched in (apps/web/app/api/chat/proposals/[messageId]/confirm/route.ts).
const PROCESSING_PLACEHOLDER = '✓ Processing…';

/**
 * A bespoke tool's outcome is its title; a confirmed action's is the sentence
 * its confirm returned (the checked-in count, an invite's fallback link). Null
 * when there is no such sentence yet.
 */
function actionReceiptSentence(
  receipt: ArgusProposalReceipt,
  proposal: WriteProposal,
  receiptText: string | null,
): string | null {
  return receipt.status === 'confirmed' &&
    proposal.tool === 'action' &&
    receiptText &&
    receiptText !== PROCESSING_PLACEHOLDER
    ? receiptText
    : null;
}

function receiptLabel(receipt: ArgusProposalReceipt): string {
  switch (receipt.status) {
    case 'confirmed':
      return receipt.edited === true ? 'Confirmed with your edits' : 'Confirmed';
    case 'cancelled':
      return 'Cancelled';
    case 'failed':
      return 'Could not complete';
  }
}

const styles = StyleSheet.create({
  actionButton: {
    flex: 1,
  },
  actions: {
    flexDirection: 'row',
    gap: 8,
  },
  decisionRail: {
    borderLeftWidth: 4,
    gap: 16,
    paddingLeft: 12,
  },
  field: {
    gap: 6,
  },
  fileAction: {
    borderRadius: 12,
    borderWidth: 1,
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  fileActions: {
    gap: 8,
  },
  header: {
    gap: 4,
  },
  itemEditor: {
    gap: 8,
  },
  numberInput: {
    borderRadius: 12,
    borderWidth: 1,
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  quantityInput: {
    flex: 1,
  },
  quantityRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 12,
  },
  room: {
    borderRadius: 12,
    borderWidth: 1,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  roomList: {
    gap: 8,
  },
  row: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: 12,
    justifyContent: 'space-between',
  },
  rowValue: {
    flex: 1,
    textAlign: 'right',
  },
  rows: {
    gap: 10,
  },
  sectionGap: {
    gap: 12,
  },
});
