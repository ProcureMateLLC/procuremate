import type {
  ChatMessagePayload,
  FollowUp,
  FollowUpDestination,
  StoredChatMessage,
  UserRole,
} from '@procuremate/shared-types';
import { useMemo, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ProcureMateMark } from '../../components/brand/procuremate-mark';
import { useAppTheme } from '../../theme/use-app-theme';
import { activityLabel, buildReadTrace, formatRelativeTime } from './presentation';
import { ArgusProposalCard, type ArgusProposalRoom } from './proposal-card';
import type { ArgusController, ArgusTransientTurn } from './use-argus-controller';

type Receipt = Extract<ChatMessagePayload, { kind: 'receipt' }>;

export function ArgusTranscript({
  busy,
  canManageLocations,
  messages,
  onCancel,
  onConfirm,
  onSuggest,
  onOpenDestination,
  canOpenWebHandoff,
  proposalOperation,
  role,
  rooms,
  roomsError,
  roomsLoading,
  transient,
}: Readonly<{
  busy: boolean;
  canManageLocations: boolean;
  messages: readonly StoredChatMessage[];
  onCancel: ArgusController['cancelProposal'];
  onConfirm: ArgusController['confirmProposal'];
  onSuggest: (prompt: string) => void;
  onOpenDestination: (destination: FollowUpDestination) => void;
  canOpenWebHandoff: boolean;
  proposalOperation: ArgusController['proposalOperation'];
  role: UserRole;
  rooms: readonly ArgusProposalRoom[];
  roomsError: boolean;
  roomsLoading: boolean;
  transient: ArgusTransientTurn | null;
}>) {
  const theme = useAppTheme();
  const scrollRef = useRef<ScrollView>(null);
  const [nearBottom, setNearBottom] = useState(true);
  const visibleMessages = useMemo(
    () => messages.filter((message) => message.payload?.kind !== 'receipt'),
    [messages],
  );
  // The row's sentence travels with the payload: for an action envelope the
  // card shows it, since it is where the outcome is written down.
  const receipts = useMemo(() => {
    const byProposal = new Map<string, { receipt: Receipt; text: string }>();
    for (const message of messages) {
      if (message.payload?.kind === 'receipt') {
        byProposal.set(message.payload.proposalRef, {
          receipt: message.payload,
          text: message.content,
        });
      }
    }
    return byProposal;
  }, [messages]);

  return (
    <ScrollView
      accessibilityLabel="Argus conversation"
      contentContainerStyle={{ gap: theme.spacing.lg, padding: theme.spacing.lg }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
      onContentSizeChange={() => {
        if (nearBottom) {
          scrollRef.current?.scrollToEnd({
            animated: !theme.reducedMotion && transient === null,
          });
        }
      }}
      onScroll={({ nativeEvent }) => {
        const remaining =
          nativeEvent.contentSize.height -
          (nativeEvent.contentOffset.y + nativeEvent.layoutMeasurement.height);
        setNearBottom(remaining < 96);
      }}
      ref={scrollRef}
      scrollEventThrottle={100}
      showsVerticalScrollIndicator={false}
      style={styles.transcript}
    >
      {visibleMessages.length === 0 && transient === null ? <Welcome /> : null}
      {visibleMessages.map((message, index) => (
        <MessageBubble
          busy={busy}
          canManageLocations={canManageLocations}
          isNewest={index === visibleMessages.length - 1}
          key={message.id}
          message={message}
          onCancel={onCancel}
          onConfirm={onConfirm}
          onSuggest={onSuggest}
          onOpenDestination={onOpenDestination}
          canOpenWebHandoff={canOpenWebHandoff}
          operation={proposalOperation?.messageId === message.id ? proposalOperation.kind : null}
          receipt={receipts.get(message.id)?.receipt ?? null}
          receiptText={receipts.get(message.id)?.text ?? null}
          role={role}
          rooms={rooms}
          roomsError={roomsError}
          roomsLoading={roomsLoading}
        />
      ))}
      {transient === null ? null : <TransientBubble transient={transient} />}
    </ScrollView>
  );
}

function Welcome() {
  const theme = useAppTheme();
  return (
    <View style={styles.assistantRow}>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <ProcureMateMark size={30} variant="aqua" />
      </View>
      <View
        style={[
          styles.assistantBubble,
          {
            backgroundColor: theme.colors.surface,
            borderRadius: theme.radii.lg,
            padding: theme.spacing.lg,
          },
        ]}
      >
        <Text style={[theme.typography.body, { color: theme.colors.text }]}>
          Ask about stock, moves, requests, or savings.
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          Argus checks your ProcureMate data and asks before changing anything.
        </Text>
      </View>
    </View>
  );
}

function MessageBubble({
  busy,
  canManageLocations,
  isNewest,
  message,
  onCancel,
  onConfirm,
  onSuggest,
  onOpenDestination,
  canOpenWebHandoff,
  operation,
  receipt,
  receiptText,
  role,
  rooms,
  roomsError,
  roomsLoading,
}: Readonly<{
  busy: boolean;
  canManageLocations: boolean;
  isNewest: boolean;
  message: StoredChatMessage;
  onCancel: ArgusController['cancelProposal'];
  onConfirm: ArgusController['confirmProposal'];
  onSuggest: (prompt: string) => void;
  onOpenDestination: (destination: FollowUpDestination) => void;
  canOpenWebHandoff: boolean;
  operation: 'confirm' | 'cancel' | null;
  receipt: Receipt | null;
  receiptText: string | null;
  role: UserRole;
  rooms: readonly ArgusProposalRoom[];
  roomsError: boolean;
  roomsLoading: boolean;
}>) {
  const theme = useAppTheme();
  const isUser = message.role === 'user';
  const payload = message.payload?.kind === 'turn' ? message.payload : null;
  const trace = buildReadTrace(payload?.readSummary ?? []);
  const suggestions =
    isNewest && payload?.proposal === undefined
      ? (payload?.suggestions ?? []).filter(
          (suggestion) =>
            suggestion.destination?.kind !== 'product' ||
            suggestion.destination.mobile.kind !== 'web_handoff' ||
            canOpenWebHandoff,
        )
      : [];
  return (
    <View style={isUser ? styles.userRow : styles.assistantRow}>
      {isUser ? null : (
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <ProcureMateMark size={30} variant="aqua" />
        </View>
      )}
      <View style={styles.messageBody}>
        <View
          style={[
            isUser ? styles.userBubble : styles.assistantBubble,
            {
              backgroundColor: isUser ? theme.colors.aquaSoft : theme.colors.surface,
              borderRadius: theme.radii.lg,
              padding: theme.spacing.lg,
            },
          ]}
        >
          <Text selectable style={[theme.typography.body, { color: theme.colors.text }]}>
            {message.content}
          </Text>
        </View>
        {trace.length === 0 ? null : (
          <View accessibilityLabel={`Argus sources: ${trace.join(', ')}`} style={styles.trace}>
            {trace.map((label) => (
              <Text
                key={label}
                style={[theme.typography.caption, { color: theme.colors.textMuted }]}
              >
                ✓ {label}
              </Text>
            ))}
          </View>
        )}
        {payload?.proposal === undefined ? null : (
          <ArgusProposalCard
            busy={busy}
            canManageLocations={canManageLocations}
            messageId={message.id}
            onCancel={onCancel}
            onConfirm={onConfirm}
            onPrepareAgain={onSuggest}
            operation={operation}
            proposal={payload.proposal}
            receipt={receipt}
            receiptText={receiptText}
            role={role}
            rooms={rooms}
            roomsError={roomsError}
            roomsLoading={roomsLoading}
          />
        )}
        {suggestions.length === 0 ? null : (
          <SuggestionChips
            busy={busy}
            onOpenDestination={onOpenDestination}
            onSuggest={onSuggest}
            suggestions={suggestions}
          />
        )}
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {formatRelativeTime(message.created_at)}
        </Text>
      </View>
    </View>
  );
}

function SuggestionChips({
  busy,
  onSuggest,
  onOpenDestination,
  suggestions,
}: Readonly<{
  busy: boolean;
  onSuggest: (prompt: string) => void;
  onOpenDestination: (destination: FollowUpDestination) => void;
  suggestions: readonly FollowUp[];
}>) {
  const theme = useAppTheme();
  return (
    <View accessibilityLabel="Suggested next actions" style={styles.suggestions}>
      {suggestions.map((suggestion) => (
        <Pressable
          accessibilityLabel={suggestion.label}
          accessibilityRole="button"
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          key={suggestion.prompt}
          onPress={() =>
            suggestion.destination === undefined
              ? onSuggest(suggestion.prompt)
              : onOpenDestination(suggestion.destination)
          }
          style={({ pressed }) => [
            styles.suggestion,
            {
              backgroundColor:
                suggestion.tone === 'move' ? theme.colors.move : theme.colors.aquaSoft,
              borderColor: suggestion.tone === 'move' ? theme.colors.move : theme.colors.aqua,
              borderRadius: theme.radii.pill,
              minHeight: theme.sizing.minimumTouchTarget,
              opacity: busy ? 0.45 : pressed ? 0.78 : 1,
            },
          ]}
        >
          <Text
            style={[
              theme.typography.caption,
              { color: suggestion.tone === 'move' ? theme.colors.onMove : theme.colors.text },
            ]}
          >
            {suggestion.label}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

function TransientBubble({ transient }: Readonly<{ transient: ArgusTransientTurn }>) {
  const theme = useAppTheme();
  const text =
    transient.activity !== null
      ? activityLabel(transient.activity)
      : transient.content.length > 0
        ? transient.content
        : transient.status === 'sending'
          ? 'Sending…'
          : 'Argus is checking…';
  const completionAnnouncement =
    transient.status !== 'reconciling'
      ? null
      : transient.content.trim().length > 0
        ? `Argus answered: ${transient.content.trim()}`
        : transient.proposal === null
          ? 'Argus finished answering.'
          : 'Argus finished preparing an action.';

  return (
    <View
      accessibilityLabel={
        completionAnnouncement ?? (transient.activity === null ? undefined : text)
      }
      accessibilityLiveRegion={
        completionAnnouncement !== null || transient.activity !== null ? 'polite' : 'none'
      }
      accessibilityRole={completionAnnouncement === null ? undefined : 'alert'}
      accessible={completionAnnouncement !== null || transient.activity !== null}
      style={styles.assistantRow}
    >
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <ProcureMateMark size={30} variant="aqua" />
      </View>
      <View
        style={[
          styles.assistantBubble,
          {
            backgroundColor: theme.colors.surface,
            borderRadius: theme.radii.lg,
            padding: theme.spacing.lg,
          },
        ]}
      >
        <Text selectable style={[theme.typography.body, { color: theme.colors.text }]}>
          {text}
        </Text>
        {transient.proposal === null ? null : (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            Preparing a confirmable action…
          </Text>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  assistantBubble: { alignSelf: 'flex-start' },
  assistantRow: { alignItems: 'flex-start', flexDirection: 'row', gap: 10 },
  messageBody: { flex: 1, gap: 8 },
  suggestion: {
    alignItems: 'center',
    borderWidth: 1,
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  suggestions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  trace: { gap: 3 },
  transcript: { flex: 1 },
  userBubble: { alignSelf: 'flex-end' },
  userRow: { alignItems: 'flex-end', marginLeft: 42 },
});
