import type {
  FollowUpDestination,
  StoredChatMessage,
  WriteProposal,
} from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { ProcureMateMark } from '../../components/brand/procuremate-mark';
import { ScreenHeader } from '../../components/ui/screen-header';
import { Icon } from '../../components/ui/icon';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { StatePanel } from '../../components/ui/state-panel';
import { loadLocations } from '../../lib/api/locations';
import { mobileProductQueryKey } from '../../lib/query/query-key';
import type { ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { ArgusComposer } from './argus-composer';
import { ArgusThreadList } from './argus-thread-list';
import { ArgusTranscript } from './argus-transcript';
import { availableFileActions, fileSelectionNeedsRoom } from './proposal-presentation';
import { resolveArgusSeedPrompt, type ArgusSeedPromptKey } from './seed-prompts';
import { useArgusController } from './use-argus-controller';

export function ArgusScreen({
  bootstrap,
  onBack,
  onSeedPromptConsumed,
  entryQuery,
  entryAction,
  onEntryConsumed,
  seedPromptKey = null,
  onOpenDestination,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onBack: () => void;
  onSeedPromptConsumed?: () => void;
  entryQuery?: string;
  entryAction?: 'history' | 'new';
  onEntryConsumed?: () => void;
  seedPromptKey?: ArgusSeedPromptKey | null;
  onOpenDestination?: (destination: FollowUpDestination) => void;
}>) {
  const theme = useAppTheme();
  const controller = useArgusController(bootstrap);
  const [threadsVisible, setThreadsVisible] = useState(false);
  const claimedEntryRef = useRef<string | null>(null);
  const claimedSeedRef = useRef<ArgusSeedPromptKey | null>(null);
  const needsRooms = useMemo(
    () => unresolvedProposalsNeedRooms(controller.messages),
    [controller.messages],
  );
  const locationsQuery = useQuery({
    enabled: needsRooms,
    queryKey: mobileProductQueryKey(
      { organizationId: bootstrap.organization.id, userId: bootstrap.user.id },
      'locations',
    ),
    queryFn: ({ signal }) => loadLocations({ signal }),
  });
  const rooms = useMemo(
    () =>
      (locationsQuery.data?.buildings ?? []).flatMap((building) =>
        building.rooms.map((room) => ({
          buildingName: building.name,
          id: room.id,
          name: room.name,
        })),
      ),
    [locationsQuery.data],
  );

  useEffect(() => {
    if (
      seedPromptKey === null ||
      !controller.initialized ||
      claimedSeedRef.current === seedPromptKey
    ) {
      return;
    }
    claimedSeedRef.current = seedPromptKey;
    onSeedPromptConsumed?.();
    void controller.send(resolveArgusSeedPrompt(seedPromptKey));
  }, [controller, onSeedPromptConsumed, seedPromptKey]);

  useEffect(() => {
    if (entryQuery === undefined && entryAction === undefined) {
      claimedEntryRef.current = null;
      return;
    }
    if (!controller.initialized || controller.busy || entryAction === 'history') return;
    const key = JSON.stringify([entryAction, entryQuery]);
    if (claimedEntryRef.current === key) return;
    claimedEntryRef.current = key;
    if (entryAction === 'new' || entryQuery !== undefined) controller.newConversation();
    if (entryQuery !== undefined) controller.setDraft(entryQuery.slice(0, 20_000));
    onEntryConsumed?.();
  }, [controller, entryAction, entryQuery, onEntryConsumed]);

  if (!controller.initialized) {
    if (controller.threadsError !== null) {
      return (
        <AppScreen>
          <View style={[styles.centered, { padding: theme.spacing.xl }]}>
            <Button label="Back" onPress={onBack} variant="quiet" />
            <StatePanel
              actionLabel="Try again"
              description={problemMessage(controller.threadsError)}
              onAction={controller.retryLoad}
              title="Argus could not load"
              tone="error"
            />
          </View>
        </AppScreen>
      );
    }
    return (
      <AppScreen>
        <View style={[styles.centered, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
          <Button label="Back" onPress={onBack} variant="quiet" />
          <View
            accessibilityLabel="Loading Argus"
            accessibilityRole="progressbar"
            style={{ gap: theme.spacing.lg }}
          >
            <ProcureMateMark size={56} variant="aqua" />
            <Text style={[theme.typography.title, { color: theme.colors.text }]}>Argus</Text>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              Loading saved conversations…
            </Text>
          </View>
        </View>
      </AppScreen>
    );
  }

  return (
    <AppScreen>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.screen}
      >
        <ScreenHeader
          title="Argus"
          onBack={onBack}
          action={
            <Pressable
              accessibilityLabel="Conversations"
              accessibilityRole="button"
              accessibilityState={{ disabled: controller.busy }}
              disabled={controller.busy}
              onPress={() => setThreadsVisible(true)}
              style={styles.headerAction}
            >
              <Icon name="timeline" color={theme.colors.text} size={22} />
            </Pressable>
          }
        />

        {controller.error === null && controller.threadsError === null ? null : (
          <View style={{ paddingHorizontal: theme.spacing.xl, paddingTop: theme.spacing.md }}>
            <View accessibilityRole="alert" accessible>
              <StatePanel
                actionLabel={controller.canRetry ? 'Try again' : 'Refresh'}
                description={controller.error ?? problemMessage(controller.threadsError)}
                onAction={controller.canRetry ? controller.retry : controller.retryLoad}
                title="Argus needs another try"
                tone="error"
              />
            </View>
          </View>
        )}

        {needsRooms && locationsQuery.isError ? (
          <View style={{ paddingHorizontal: theme.spacing.xl, paddingTop: theme.spacing.md }}>
            <StatePanel
              actionLabel="Try again"
              description={problemMessage(locationsQuery.error)}
              onAction={() => void locationsQuery.refetch()}
              title="Rooms could not load"
              tone="error"
            />
          </View>
        ) : null}

        {controller.loadingThread ? (
          <View
            accessibilityLabel="Loading conversation"
            accessibilityRole="progressbar"
            style={[styles.centered, { padding: theme.spacing.xl }]}
          >
            <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
              Loading conversation…
            </Text>
          </View>
        ) : (
          <ArgusTranscript
            busy={controller.busy}
            canManageLocations={bootstrap.role !== 'staff' && bootstrap.capabilities.web_handoff}
            messages={controller.messages}
            onCancel={controller.cancelProposal}
            onConfirm={controller.confirmProposal}
            onSuggest={(prompt) => void controller.send(prompt)}
            onOpenDestination={onOpenDestination ?? (() => undefined)}
            canOpenWebHandoff={bootstrap.capabilities.web_handoff}
            proposalOperation={controller.proposalOperation}
            role={bootstrap.role}
            rooms={rooms}
            roomsError={needsRooms && locationsQuery.isError}
            roomsLoading={
              needsRooms && locationsQuery.data === undefined && locationsQuery.isPending
            }
            transient={controller.transient}
          />
        )}

        <ArgusComposer
          attachmentName={controller.attachment?.name ?? null}
          attachmentPending={controller.attachmentPending}
          onAttach={() => void controller.attach()}
          onRemoveAttachment={controller.removeAttachment}
          busy={controller.busy}
          draft={controller.draft}
          onChange={controller.setDraft}
          onSend={() => void controller.send()}
          onStop={controller.stop}
          streaming={controller.transient !== null}
        />
        <ArgusThreadList
          activeId={controller.activeId}
          onClose={() => {
            setThreadsVisible(false);
            if (entryAction === 'history') onEntryConsumed?.();
          }}
          onNew={() => {
            controller.newConversation();
            setThreadsVisible(false);
            if (entryAction === 'history') onEntryConsumed?.();
          }}
          onOpen={(thread) => {
            controller.openThread(thread);
            setThreadsVisible(false);
            if (entryAction === 'history') onEntryConsumed?.();
          }}
          threads={controller.threads}
          visible={threadsVisible || entryAction === 'history'}
        />
      </KeyboardAvoidingView>
    </AppScreen>
  );
}

function unresolvedProposalsNeedRooms(messages: readonly StoredChatMessage[]): boolean {
  const resolved = new Set(
    messages.flatMap((message) =>
      message.payload?.kind === 'receipt' ? [message.payload.proposalRef] : [],
    ),
  );
  return messages.some((message) => {
    const proposal = message.payload?.kind === 'turn' ? message.payload.proposal : undefined;
    return proposal !== undefined && !resolved.has(message.id) && proposalCanNeedRoom(proposal);
  });
}

function proposalCanNeedRoom(proposal: WriteProposal): boolean {
  if (proposal.tool === 'add-inventory') return proposal.roomId === null;
  if (proposal.tool !== 'file-intake') return false;
  return availableFileActions(proposal).some((action) =>
    fileSelectionNeedsRoom(proposal, [action]),
  );
}

export function ArgusOfflineScreen({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen>
      <View style={[styles.centered, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <ProcureMateMark size={56} variant="aqua" />
        <StatePanel
          description="Connect to the internet to load saved conversations or ask Argus a question."
          title="Argus needs a connection"
          tone="offline"
        />
      </View>
    </AppScreen>
  );
}

function problemMessage(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
  )
    return error.message;
  return 'Connect and try loading Argus again.';
}

const styles = StyleSheet.create({
  centered: { flex: 1, justifyContent: 'center' },
  headerAction: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: 6,
  },
  screen: { flex: 1 },
});
