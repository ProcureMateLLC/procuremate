import type {
  ChatThreadSummary,
  StoredChatMessage,
  StreamedMessage,
  WriteProposal,
} from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  cancelChatProposal,
  confirmChatProposal,
  createChatThread,
  loadChatThread,
  loadChatThreads,
} from '../../lib/api/chat';
import { streamChatTurn } from '../../lib/api/chat-stream';
import { uploadChatAttachment, type ChatAttachment } from '../../lib/api/chat-attachment';
import { pickDocument } from '../../lib/device/document';
import { isApiProblem } from '../../lib/api/envelope';
import {
  mobileProposalInvalidationPlan,
  type MobileProposalInvalidationInput,
} from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import type { ArgusProposalConfirmInput } from './proposal-card';

export type ArgusTransientTurn = Readonly<{
  activity: string | null;
  content: string;
  message: StreamedMessage | null;
  proposal: WriteProposal | null;
  status: 'sending' | 'streaming' | 'reconciling';
}>;

type ArgusProposalOperation = Readonly<{
  kind: 'confirm' | 'cancel';
  messageId: string;
}>;

export type ArgusController = Readonly<{
  attachment: ChatAttachment | null;
  attachmentPending: boolean;
  attach: () => Promise<void>;
  removeAttachment: () => void;
  activeId: string | null;
  activeTitle: string;
  busy: boolean;
  canRetry: boolean;
  draft: string;
  error: string | null;
  initialized: boolean;
  loadingThread: boolean;
  messages: readonly StoredChatMessage[];
  newConversation: () => void;
  openThread: (thread: ChatThreadSummary) => void;
  retry: () => void;
  retryLoad: () => void;
  send: (message?: string) => Promise<void>;
  setDraft: (value: string) => void;
  stop: () => Promise<void>;
  threads: readonly ChatThreadSummary[];
  threadsError: unknown;
  transient: ArgusTransientTurn | null;
  proposalOperation: ArgusProposalOperation | null;
  confirmProposal: (
    messageId: string,
    proposal: WriteProposal,
    input: ArgusProposalConfirmInput,
  ) => Promise<void>;
  cancelProposal: (messageId: string) => Promise<void>;
}>;

const emptyTransient: ArgusTransientTurn = {
  activity: null,
  content: '',
  message: null,
  proposal: null,
  status: 'sending',
};

export function useArgusController(bootstrap: ReadyMobileBootstrap): ArgusController {
  const queryClient = useQueryClient();
  const scopeIdentity = `${bootstrap.user.id}:${bootstrap.organization.id}`;
  const threadsQuery = useQuery({
    queryKey: mobileProductQueryKey(
      { organizationId: bootstrap.organization.id, userId: bootstrap.user.id },
      'chat-threads',
    ),
    queryFn: ({ signal }) => loadChatThreads({ signal }),
  });
  const [selectedActiveId, setActiveId] = useState<string | null | undefined>(undefined);
  const [draft, setDraft] = useState('');
  const [attachment, setAttachment] = useState<ChatAttachment | null>(null);
  const [attachmentPending, setAttachmentPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [transient, setTransient] = useState<ArgusTransientTurn | null>(null);
  const [canRetry, setCanRetry] = useState(false);
  const [operationPending, setOperationPending] = useState(false);
  const [proposalOperation, setProposalOperation] = useState<ArgusProposalOperation | null>(null);
  const initializedScopeRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const activeSendRef = useRef<Promise<void> | null>(null);
  const lastTurnRef = useRef<{ text: string; attachment: ChatAttachment | null } | null>(null);
  const mountedRef = useRef(true);
  const scopeGenerationRef = useRef(0);

  useEffect(() => {
    if (initializedScopeRef.current === scopeIdentity) return;
    scopeGenerationRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    activeSendRef.current = null;
    inFlightRef.current = false;
    initializedScopeRef.current = scopeIdentity;
    setActiveId(undefined);
    setDraft('');
    setAttachment(null);
    setAttachmentPending(false);
    setError(null);
    setTransient(null);
    setCanRetry(false);
    setOperationPending(false);
    setProposalOperation(null);
    lastTurnRef.current = null;
  }, [scopeIdentity]);

  const activeId =
    selectedActiveId === undefined && threadsQuery.data !== undefined
      ? (threadsQuery.data[0]?.id ?? null)
      : selectedActiveId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const detailQuery = useQuery({
    enabled: activeId !== null && activeId !== undefined,
    queryKey: mobileProductQueryKey(
      { organizationId: bootstrap.organization.id, userId: bootstrap.user.id },
      'chat-thread',
      activeId ?? 'inactive',
    ),
    queryFn: ({ signal }) => loadChatThread(assertActiveId(activeId), { signal }),
  });

  const reconcile = useCallback(
    async (threadId: string): Promise<void> => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: mobileProductQueryKey(
            { organizationId: bootstrap.organization.id, userId: bootstrap.user.id },
            'chat-thread',
            threadId,
          ),
        }),
        queryClient.invalidateQueries({
          queryKey: mobileProductQueryKey(
            { organizationId: bootstrap.organization.id, userId: bootstrap.user.id },
            'chat-threads',
          ),
        }),
      ]);
    },
    [bootstrap.organization.id, bootstrap.user.id, queryClient],
  );

  const attach = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setAttachmentPending(true);
    setError(null);
    const generation = scopeGenerationRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const result = await pickDocument();
      if (
        result.status === 'cancelled' ||
        controller.signal.aborted ||
        !mountedRef.current ||
        scopeGenerationRef.current !== generation
      )
        return;
      const uploaded = await uploadChatAttachment(result.document, {
        organizationId: bootstrap.organization.id,
        signal: controller.signal,
      });
      if (
        mountedRef.current &&
        scopeGenerationRef.current === generation &&
        !controller.signal.aborted
      ) {
        setAttachment(uploaded);
      }
    } catch (caught) {
      if (!isAbort(caught) && mountedRef.current && scopeGenerationRef.current === generation) {
        setError(problemMessage(caught, 'The file could not be attached. Try again.'));
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (mountedRef.current && scopeGenerationRef.current === generation) {
        inFlightRef.current = false;
        setAttachmentPending(false);
      }
    }
  }, [bootstrap.organization.id]);

  const performSend = useCallback(
    async (message?: string, retryAttachment?: ChatAttachment | null): Promise<void> => {
      const turnAttachment = retryAttachment === undefined ? attachment : retryAttachment;
      const text =
        (message ?? draft).trim() || (turnAttachment ? 'Please review this attachment.' : '');
      if (text.length === 0 || inFlightRef.current) return;
      inFlightRef.current = true;
      setOperationPending(true);
      setProposalOperation(null);
      setDraft('');
      setError(null);
      setCanRetry(false);
      setTransient(emptyTransient);
      lastTurnRef.current = { text, attachment: turnAttachment };
      setAttachment(null);
      let threadId = activeId ?? null;
      const requestController = new AbortController();
      abortRef.current = requestController;
      const scopeGeneration = scopeGenerationRef.current;

      try {
        if (threadId === null) {
          const created = await createChatThread({ signal: requestController.signal });
          threadId = created.id;
          setActiveId(created.id);
          await queryClient.invalidateQueries({
            queryKey: mobileProductQueryKey(
              { organizationId: bootstrap.organization.id, userId: bootstrap.user.id },
              'chat-threads',
            ),
          });
        }
        setTransient((current) => (current === null ? null : { ...current, status: 'streaming' }));
        let failed = false;

        for await (const event of streamChatTurn(
          { message: text, threadId, ...(turnAttachment ? { attachment: turnAttachment } : {}) },
          { signal: requestController.signal },
        )) {
          if (!mountedRef.current || scopeGenerationRef.current !== scopeGeneration) break;
          if (event.type === 'activity') {
            setTransient((current) =>
              current === null ? null : { ...current, activity: event.tool },
            );
          } else if (event.type === 'text') {
            setTransient((current) =>
              current === null
                ? null
                : {
                    ...current,
                    activity: null,
                    content: current.content + event.delta,
                  },
            );
          } else if (event.type === 'proposal') {
            setTransient((current) =>
              current === null ? null : { ...current, proposal: event.proposal },
            );
          } else if (event.type === 'done') {
            setTransient({
              activity: null,
              content: event.message.content,
              message: event.message,
              proposal:
                event.message.payload?.kind === 'turn'
                  ? (event.message.payload.proposal ?? null)
                  : null,
              status: 'reconciling',
            });
          } else {
            failed = true;
            setError(event.message);
            setCanRetry(true);
          }
        }

        await reconcile(threadId);
        if (!failed) {
          lastTurnRef.current = null;
          setCanRetry(false);
        }
      } catch (caught) {
        if (
          !isAbort(caught) &&
          mountedRef.current &&
          scopeGenerationRef.current === scopeGeneration
        ) {
          setError(problemMessage(caught, 'Argus could not finish that request.'));
          setCanRetry(true);
        }
        if (threadId !== null) await reconcile(threadId).catch(() => undefined);
      } finally {
        if (abortRef.current === requestController) abortRef.current = null;
        if (mountedRef.current && scopeGenerationRef.current === scopeGeneration) {
          inFlightRef.current = false;
          setOperationPending(false);
          setTransient(null);
        }
      }
    },
    [
      activeId,
      attachment,
      bootstrap.organization.id,
      bootstrap.user.id,
      draft,
      queryClient,
      reconcile,
    ],
  );

  const send = useCallback(
    (message?: string, retryAttachment?: ChatAttachment | null): Promise<void> => {
      if (inFlightRef.current) return activeSendRef.current ?? Promise.resolve();
      const running = performSend(message, retryAttachment);
      activeSendRef.current = running;
      void running.then(() => {
        if (activeSendRef.current === running) activeSendRef.current = null;
      });
      return running;
    },
    [performSend],
  );

  const retry = useCallback(() => {
    const turn = lastTurnRef.current;
    if (turn === null || inFlightRef.current) return;
    void send(turn.text, turn.attachment);
  }, [send]);

  const newConversation = useCallback(() => {
    scopeGenerationRef.current += 1;
    abortRef.current?.abort();
    inFlightRef.current = false;
    setOperationPending(false);
    setActiveId(null);
    setDraft('');
    setAttachment(null);
    setAttachmentPending(false);
    setError(null);
    setTransient(null);
    setCanRetry(false);
    setProposalOperation(null);
    lastTurnRef.current = null;
  }, []);

  const openThread = useCallback((thread: ChatThreadSummary) => {
    scopeGenerationRef.current += 1;
    abortRef.current?.abort();
    inFlightRef.current = false;
    setOperationPending(false);
    setActiveId(thread.id);
    setDraft('');
    setAttachment(null);
    setAttachmentPending(false);
    setError(null);
    setTransient(null);
    setCanRetry(false);
    setProposalOperation(null);
    lastTurnRef.current = null;
  }, []);

  const confirmProposal = useCallback(
    async (
      messageId: string,
      proposal: WriteProposal,
      input: ArgusProposalConfirmInput,
    ): Promise<void> => {
      if (inFlightRef.current || activeId === null || activeId === undefined) return;
      inFlightRef.current = true;
      setOperationPending(true);
      setProposalOperation({ kind: 'confirm', messageId });
      setError(null);
      const controller = new AbortController();
      abortRef.current = controller;
      const scopeGeneration = scopeGenerationRef.current;
      try {
        const receipt = await confirmChatProposal(messageId, input, {
          signal: controller.signal,
        });
        await reconcile(activeId);
        const receiptPayload = receipt.payload;
        if (receiptPayload?.kind !== 'receipt' || receiptPayload.proposalRef !== messageId) {
          if (mountedRef.current && scopeGenerationRef.current === scopeGeneration) {
            setError('Argus returned an invalid action receipt. Refresh and review the action.');
          }
        } else if (receiptPayload.status === 'confirmed') {
          const invalidationInput: MobileProposalInvalidationInput =
            proposal.tool === 'file-intake'
              ? { tool: 'file-intake', selectedActions: input.selectedActions ?? [] }
              : { tool: proposal.tool };
          await Promise.all(
            mobileProposalInvalidationPlan(
              { organizationId: bootstrap.organization.id, userId: bootstrap.user.id },
              invalidationInput,
            ).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
          );
        }
      } catch (caught) {
        if (!isAbort(caught)) {
          await reconcile(activeId).catch(() => undefined);
          if (mountedRef.current && scopeGenerationRef.current === scopeGeneration) {
            setError(proposalProblemMessage(caught, 'Argus could not confirm that action.'));
          }
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        if (mountedRef.current && scopeGenerationRef.current === scopeGeneration) {
          inFlightRef.current = false;
          setOperationPending(false);
          setProposalOperation(null);
        }
      }
    },
    [activeId, bootstrap.organization.id, bootstrap.user.id, queryClient, reconcile],
  );

  const cancelProposal = useCallback(
    async (messageId: string): Promise<void> => {
      if (inFlightRef.current || activeId === null || activeId === undefined) return;
      inFlightRef.current = true;
      setOperationPending(true);
      setProposalOperation({ kind: 'cancel', messageId });
      setError(null);
      const controller = new AbortController();
      abortRef.current = controller;
      const scopeGeneration = scopeGenerationRef.current;
      try {
        const receipt = await cancelChatProposal(messageId, { signal: controller.signal });
        await reconcile(activeId);
        if (
          (receipt.payload?.kind !== 'receipt' || receipt.payload.proposalRef !== messageId) &&
          mountedRef.current &&
          scopeGenerationRef.current === scopeGeneration
        ) {
          setError(
            'Argus returned an invalid cancellation receipt. Refresh and review the action.',
          );
        }
      } catch (caught) {
        if (!isAbort(caught)) {
          await reconcile(activeId).catch(() => undefined);
          if (mountedRef.current && scopeGenerationRef.current === scopeGeneration) {
            setError(proposalProblemMessage(caught, 'Argus could not cancel that action.'));
          }
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        if (mountedRef.current && scopeGenerationRef.current === scopeGeneration) {
          inFlightRef.current = false;
          setOperationPending(false);
          setProposalOperation(null);
        }
      }
    },
    [activeId, reconcile],
  );

  const threads = threadsQuery.data ?? [];
  const activeTitle =
    activeId === null
      ? 'New conversation'
      : (threads.find((thread) => thread.id === activeId)?.title ??
        detailQuery.data?.thread.title ??
        'Argus');

  return {
    activeId: activeId ?? null,
    activeTitle,
    attachment,
    attachmentPending,
    attach,
    removeAttachment: () => {
      if (!inFlightRef.current) setAttachment(null);
    },
    busy: operationPending || attachmentPending || transient !== null,
    canRetry,
    draft,
    error,
    initialized: threadsQuery.data !== undefined && activeId !== undefined,
    loadingThread: activeId !== null && detailQuery.data === undefined && detailQuery.isPending,
    messages: detailQuery.data?.messages ?? [],
    newConversation,
    openThread,
    retry,
    retryLoad: () => {
      void threadsQuery.refetch();
      if (activeId !== null && activeId !== undefined) void detailQuery.refetch();
    },
    send,
    setDraft,
    stop: async () => {
      abortRef.current?.abort();
      await activeSendRef.current;
    },
    threads,
    threadsError: threadsQuery.error ?? detailQuery.error,
    transient,
    proposalOperation,
    confirmProposal,
    cancelProposal,
  };
}

function assertActiveId(activeId: string | null | undefined): string {
  if (activeId === null || activeId === undefined) throw new Error('No active Argus thread');
  return activeId;
}

function isAbort(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === 'AbortError') ||
    (isApiProblem(error) && error.kind === 'aborted')
  );
}

function problemMessage(error: unknown, fallback: string): string {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : fallback;
}

function proposalProblemMessage(error: unknown, fallback: string): string {
  if (!isApiProblem(error)) return problemMessage(error, fallback);
  switch (error.kind) {
    case 'forbidden':
      return 'Nothing changed. A manager must start this action in their own Argus conversation.';
    case 'conflict':
      return 'This action was already resolved. Refresh to review its current status.';
    case 'validation':
      return 'That action is out of date. Ask Argus to prepare it again.';
    default:
      return error.message;
  }
}
