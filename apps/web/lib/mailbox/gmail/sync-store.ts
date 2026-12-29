import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@procuremate/shared-types';
import {
  acquireSourceLease,
  releaseSourceLease,
  SourceProcessingError,
  type SourceLease,
} from '@/lib/sources/processing';
import {
  gmailConsentSchema,
  gmailSyncProgressSchema,
  GmailError,
  type GmailConfig,
} from './contracts';
import { gmailSourceLifecycle } from './source-store';
import { getGmailAccess } from './lifecycle';
import { createGmailReader, GmailReadError, historyIdSchema } from './read';
import {
  advanceGmailSync,
  beginGmailSync,
  gmailCheckpointSchema,
  type GmailCheckpoint,
  type GmailSyncScope,
} from './sync';
import type { GmailHttp } from './oauth';
import { captureGmailSource } from './capture-store';

/** Drain one already-accepted message before spending another list-page read.
 * When empty, accept one page and capture one candidate. Every step is durable. */
export async function runGmailSource(
  client: SupabaseClient<Database>,
  id: string,
  config: GmailConfig,
  http: GmailHttp = {},
) {
  const capture = await captureGmailSource(client, id, config, http);
  if (capture.state !== 'idle') return capture;
  const poll = await pollGmailSource(client, id, config, http);
  if (poll.state === 'busy') return poll;
  return captureGmailSource(client, id, config, http);
}

type Client = SupabaseClient<Database>;
const sourceCheckpointSchema = z.strictObject({
  version: z.literal('gmail-source-v1'),
  authorizedAt: z.number().int().nonnegative(),
  initialHistoryId: historyIdSchema,
  sync: gmailCheckpointSchema.nullable(),
});
function check(error: { code?: string } | null) {
  if (error)
    throw new SourceProcessingError(
      error.code === '42501' ? 'forbidden' : error.code === '23505' ? 'conflict' : 'unavailable',
    );
}
export async function loadGmailSyncProgress(client: Client, connectionId: string) {
  const { data, error } = await client.rpc('gmail_sync_progress_v1', {
    p_connection: z.uuid().parse(connectionId),
  });
  check(error);
  const parsed = gmailSyncProgressSchema.safeParse(data);
  if (!parsed.success || parsed.data.connectionId !== connectionId)
    throw new SourceProcessingError('unavailable');
  return parsed.data;
}
export async function requestGmailPoll(client: Client, connectionId: string) {
  const { error } = await client.rpc('gmail_request_poll_v1', {
    p_connection: z.uuid().parse(connectionId),
  });
  check(error);
}
export async function dueGmailSources(client: Client) {
  const { data, error } = await client.rpc('gmail_due_work_v1');
  check(error);
  return z.array(z.uuid()).max(10).parse(data);
}

/** One bounded run, not an acknowledgment of mailbox or spend completeness.
 * Provider HTTP may be doubled explicitly in tests; internal persistence never is. */
export async function pollGmailSource(
  client: Client,
  connectionId: string,
  config: GmailConfig,
  http: GmailHttp = {},
) {
  const lease = await acquireSourceLease(client, connectionId, 'gmail');
  if (!lease) return { state: 'busy' as const, accepted: 0 };
  const now = http.now ?? Date.now;
  let failure: 'provider_unavailable' | 'invalid_source' | 'needs_reauth' | undefined;
  let accepted = 0;
  try {
    if (lease.status !== 'active') {
      await releaseSourceLease(client, lease);
      throw new GmailError('needs_reauth');
    }
    const started = await client.rpc('gmail_begin_poll_v1', {
      p_connection: lease.connectionId,
      p_token: lease.token,
    });
    check(started.error);
    const stored = sourceCheckpointSchema.parse(lease.checkpoint);
    const scope: GmailSyncScope = {
      binding: {
        connectionId: lease.connectionId,
        organizationId: lease.organizationId,
        mailbox: lease.accountKey,
      },
      consent: gmailConsentSchema.parse(lease.consent),
      authorizedAt: stored.authorizedAt,
    };
    const lifecycle = gmailSourceLifecycle(client, undefined, lease);
    const reader = createGmailReader(
      scope.binding,
      (b) => getGmailAccess(b, config, lifecycle, http),
      { fetch: http.fetch, now, maxRequests: 12, maxBytes: 8 * 1024 * 1024, maxDurationMs: 45000 },
    );
    const persist = async (
      expected: GmailCheckpoint | null,
      next: GmailCheckpoint,
      messages: Json[],
    ) => {
      const result = await client.rpc('gmail_accept_page_v1', {
        p_connection: lease.connectionId,
        p_token: lease.token,
        p_version: lease.checkpointVersion,
        p_expected: expected,
        p_next: next,
        p_messages: messages,
      });
      check(result.error);
      const receipt = z
        .strictObject({
          checkpointVersion: z.number().int().positive(),
          accepted: z.number().int().nonnegative(),
        })
        .parse(result.data);
      if (
        receipt.checkpointVersion !== lease.checkpointVersion + 1 ||
        receipt.accepted !== messages.length
      )
        throw new GmailReadError('invalid_response');
      lease.checkpointVersion = receipt.checkpointVersion;
      accepted += receipt.accepted;
    };
    let current = stored.sync;
    if (!current) {
      current = await beginGmailSync(scope, reader, now);
      if (BigInt(stored.initialHistoryId) > BigInt(current.historyId))
        throw new GmailReadError('invalid_response');
      // Authorization watermark survives delayed worker startup and backfill.
      current.historyId = stored.initialHistoryId;
      await persist(null, current, []);
    }
    const next = await advanceGmailSync(
      scope,
      current,
      reader,
      {
        commit: (input) =>
          persist(
            input.expected,
            input.next,
            input.messages.map((message) => ({ ...message })),
          ),
      },
      now,
    );
    return { state: next.progress.state, accepted };
  } catch (error) {
    failure =
      (error instanceof GmailError || error instanceof GmailReadError) &&
      error.code === 'needs_reauth'
        ? 'needs_reauth'
        : error instanceof z.ZodError ||
            (error instanceof GmailReadError && error.code === 'invalid_response')
          ? 'invalid_source'
          : 'provider_unavailable';
    throw error;
  } finally {
    await finishPoll(client, lease, failure);
  }
}
async function finishPoll(
  client: Client,
  lease: SourceLease,
  error?: 'provider_unavailable' | 'invalid_source' | 'needs_reauth',
) {
  const result = await client.rpc('gmail_finish_poll_v1', {
    p_connection: lease.connectionId,
    p_token: lease.token,
    ...(error ? { p_error: error } : {}),
  });
  // A concurrent stop/removal or the refresh path's needsReauth already fenced
  // this lease. Never reacquire it or reactivate the connection to finish a run.
  if (result.error?.code === '42501') return;
  check(result.error);
}
