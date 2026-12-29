import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { gmailConsentSchema, type GmailBinding, type GmailConsent } from './contracts';
import { GmailReadError, historyIdSchema, assertGmailReaderScope, type GmailReader } from './read';

export const gmailCheckpointSchema = z
  .object({
    version: z.literal('gmail-sync-v1'),
    scope: z.string().regex(/^[a-f0-9]{64}$/),
    phase: z.enum(['backfill', 'history', 'idle']),
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    historyId: historyIdSchema,
    page: z.string().max(4096).nullable(),
    seenPages: z.array(z.string().max(64)).max(10000),
    gaps: z.array(z.enum(['history_expired', 'window_limited'])).max(2),
  })
  .strict();
export type GmailCheckpoint = z.infer<typeof gmailCheckpointSchema>;
export interface GmailSyncScope {
  binding: GmailBinding;
  consent: GmailConsent;
  authorizedAt: number;
}
export interface GmailMessageHint {
  id: string;
  change: 'inspect' | 'deleted';
  revision: string | null;
  candidateSource: 'procurement_search' | 'history';
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function scopeKey(scope: GmailSyncScope) {
  const consent = gmailConsentSchema.parse(scope.consent);
  if (!Number.isSafeInteger(scope.authorizedAt) || scope.authorizedAt < 0)
    throw new GmailReadError('invalid_response');
  return hash(
    JSON.stringify({
      version: 'gmail-sync-v1',
      ...scope.binding,
      consent,
      authorizedAt: scope.authorizedAt,
    }),
  );
}
export interface GmailPageSink {
  /** P14 atomic delivery acceptance + checkpoint CAS, under its connection lease.
   * Each message becomes idempotent intake work, not a verified purchase. Deletions
   * never erase financial facts. No acknowledgement before this commits. */
  commit(input: {
    scope: GmailSyncScope;
    expected: GmailCheckpoint;
    next: GmailCheckpoint;
    messages: GmailMessageHint[];
  }): Promise<void>;
}
export async function beginGmailSync(
  scope: GmailSyncScope,
  reader: GmailReader,
  now: () => number = Date.now,
): Promise<GmailCheckpoint> {
  assertGmailReaderScope(scope.binding, reader);
  const key = scopeKey(scope);
  const profile = await reader.profile();
  if (profile.emailAddress.toLowerCase() !== scope.binding.mailbox)
    throw new GmailReadError('forbidden');
  const end = now();
  if (!Number.isSafeInteger(end) || end < scope.authorizedAt)
    throw new GmailReadError('invalid_response');
  const requested = scope.authorizedAt - scope.consent.historyDays * 86400000;
  const start = Math.max(0, requested, end - 90 * 86400000);
  return {
    version: 'gmail-sync-v1',
    scope: key,
    phase: 'backfill',
    start,
    end,
    historyId: profile.historyId,
    page: null,
    seenPages: [],
    gaps: start > Math.max(0, requested) ? ['window_limited'] : [],
  };
}
/** One bounded native page. P14 schedules continuation until idle; never truncate at a page count. */
export async function advanceGmailSync(
  scope: GmailSyncScope,
  input: unknown,
  reader: GmailReader,
  sink: GmailPageSink,
  now: () => number = Date.now,
) {
  assertGmailReaderScope(scope.binding, reader);
  const checked = gmailCheckpointSchema.safeParse(input);
  if (!checked.success) throw new GmailReadError('invalid_response');
  const current = checked.data;
  if (current.scope !== scopeKey(scope)) throw new GmailReadError('forbidden');
  const next: GmailCheckpoint = {
    ...current,
    seenPages: [...current.seenPages],
    gaps: [...current.gaps],
  };
  const messages = new Map<string, GmailMessageHint>();
  let page: string | undefined;
  if (current.phase === 'idle') {
    // Poll both native history and the selected procurement search. History metadata
    // alone cannot identify a PDF with an unusual subject, while search supplies it
    // without reading unrelated bodies. Keep the prior watermark through all pages.
    const end = now();
    if (!Number.isSafeInteger(end) || end < current.end)
      throw new GmailReadError('invalid_response');
    next.start = Math.max(current.end, end - 90 * 86400000);
    next.end = end;
    next.phase = 'backfill';
    if (next.start > current.end && !next.gaps.includes('window_limited'))
      next.gaps.push('window_limited');
  } else if (current.phase === 'backfill') {
    if (current.start < current.end) {
      const result = await reader.list(
        current.start,
        current.end,
        scope.consent.folders,
        current.page,
      );
      for (const item of result.messages)
        messages.set(item.id, {
          id: item.id,
          change: 'inspect',
          revision: null,
          candidateSource: 'procurement_search',
        });
      page = result.nextPageToken;
    }
    if (!page) next.phase = 'history';
  } else {
    try {
      const result = await reader.history(current.historyId, current.page);
      let prior = BigInt(current.historyId);
      for (const event of result.history) {
        if (BigInt(event.id) < prior) throw new GmailReadError('invalid_response');
        prior = BigInt(event.id);
        for (const change of [...event.messagesAdded, ...event.labelsAdded, ...event.labelsRemoved])
          messages.set(change.message.id, {
            id: change.message.id,
            change: 'inspect',
            revision: event.id,
            candidateSource: 'history',
          });
        for (const change of event.messagesDeleted)
          messages.set(change.message.id, {
            id: change.message.id,
            change: 'deleted',
            revision: event.id,
            candidateSource: 'history',
          });
      }
      if (BigInt(result.historyId) < prior) throw new GmailReadError('invalid_response');
      page = result.nextPageToken;
      if (!page) {
        next.historyId = result.historyId;
        next.phase = 'idle';
      } else next.phase = 'history';
    } catch (error) {
      if (!(error instanceof GmailReadError) || error.code !== 'missing') throw error;
      const restarted = await beginGmailSync(scope, reader, now);
      Object.assign(next, restarted, {
        gaps: [...new Set([...current.gaps, ...restarted.gaps, 'history_expired' as const])],
      });
    }
  }
  if (page) {
    const key = hash(page);
    if (next.seenPages.includes(key) || next.seenPages.length >= 10000)
      throw new GmailReadError('limit');
    next.seenPages.push(key);
    next.page = page;
  } else {
    next.page = null;
    next.seenPages = [];
  }
  await sink.commit({ scope, expected: current, next, messages: [...messages.values()] });
  return {
    checkpoint: next,
    progress: {
      state: next.phase === 'idle' ? ('caught_up' as const) : ('in_progress' as const),
      scope: 'Selected incoming procurement candidates; not complete spend',
      coverageGaps: next.gaps,
      acceptedMessageChanges: messages.size,
    },
  };
}
