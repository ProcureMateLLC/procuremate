import { describe, it, expect, vi } from 'vitest';
import {
  advanceGmailSync,
  beginGmailSync,
  type GmailPageSink,
  type GmailCheckpoint,
} from '../sync';
import { readerFixture, scope } from './mail-fixture';
import { now } from './fixture';

describe('Gmail native sync checkpoints', () => {
  it('pages all selected history then reconciles changes since a pre-backfill watermark', async () => {
    const f = readerFixture((url) => {
      if (url.pathname.endsWith('profile'))
        return { emailAddress: scope.binding.mailbox, historyId: '9007199254740993' };
      if (url.pathname.endsWith('messages'))
        return url.searchParams.has('pageToken')
          ? { messages: [{ id: 'second' }] }
          : { messages: [{ id: 'first' }], nextPageToken: 'next' };
      return {
        historyId: '9007199254740995',
        history: [
          { id: '9007199254740994', messagesAdded: [{ message: { id: 'during' } }] },
          { id: '9007199254740995', messagesDeleted: [{ message: { id: 'first' } }] },
        ],
      };
    });
    const sink = { commit: vi.fn<GmailPageSink['commit']>().mockResolvedValue(undefined) };
    let cursor = await beginGmailSync(scope, f.reader, () => now + 1000);
    expect(cursor.historyId).toBe('9007199254740993');
    cursor = (await advanceGmailSync(scope, cursor, f.reader, sink)).checkpoint;
    expect(cursor.phase).toBe('backfill');
    cursor = (await advanceGmailSync(scope, cursor, f.reader, sink)).checkpoint;
    expect(cursor.phase).toBe('history');
    const result = await advanceGmailSync(scope, cursor, f.reader, sink);
    expect(result.checkpoint).toMatchObject({ phase: 'idle', historyId: '9007199254740995' });
    expect(sink.commit.mock.calls[2]?.[0].messages).toEqual([
      { id: 'during', change: 'inspect', revision: '9007199254740994', candidateSource: 'history' },
      { id: 'first', change: 'deleted', revision: '9007199254740995', candidateSource: 'history' },
    ]);
    expect(result.progress.scope).toContain('not complete spend');
  });
  it('does not advance the history watermark until its final page', async () => {
    const f = readerFixture((url) =>
      url.pathname.endsWith('profile')
        ? { emailAddress: scope.binding.mailbox, historyId: '10' }
        : url.searchParams.has('pageToken')
          ? { historyId: '30', history: [{ id: '30' }] }
          : { historyId: '20', nextPageToken: 'more', history: [{ id: '15' }] },
    );
    const cursor = {
      ...(await beginGmailSync(scope, f.reader, () => now)),
      phase: 'history' as const,
    };
    const sink = { commit: vi.fn().mockResolvedValue(undefined) };
    const middle = await advanceGmailSync(scope, cursor, f.reader, sink);
    expect(middle.checkpoint.historyId).toBe('10');
    const end = await advanceGmailSync(scope, middle.checkpoint, f.reader, sink);
    expect(end.checkpoint.historyId).toBe('30');
  });
  it('polls the native procurement search after initial sync, so unusual-subject PDFs are not lost', async () => {
    const f = readerFixture((url) => {
      if (url.pathname.endsWith('profile'))
        return { emailAddress: scope.binding.mailbox, historyId: '10' };
      if (url.pathname.endsWith('messages')) return { messages: [{ id: 'pdf-subject-unknown' }] };
      return { historyId: '20' };
    });
    const sink = { commit: vi.fn<GmailPageSink['commit']>().mockResolvedValue(undefined) };
    const start = await beginGmailSync(scope, f.reader, () => now);
    const idle: GmailCheckpoint = { ...start, phase: 'idle' };
    const poll = await advanceGmailSync(scope, idle, f.reader, sink, () => now + 60000);
    expect(poll.checkpoint).toMatchObject({
      phase: 'backfill',
      start: now,
      end: now + 60000,
      historyId: '10',
    });
    const search = await advanceGmailSync(scope, poll.checkpoint, f.reader, sink);
    expect(sink.commit.mock.calls[1]?.[0].messages).toEqual([
      {
        id: 'pdf-subject-unknown',
        change: 'inspect',
        revision: null,
        candidateSource: 'procurement_search',
      },
    ]);
    expect(search.checkpoint.historyId).toBe('10');
    const history = await advanceGmailSync(scope, search.checkpoint, f.reader, sink);
    expect(history.checkpoint).toMatchObject({ phase: 'idle', historyId: '20' });
  });
  it('rejects wrong-org and changed-consent cursors before reads or checkpoint writes', async () => {
    const f = readerFixture(() => ({ emailAddress: scope.binding.mailbox, historyId: '1' }));
    const cursor = await beginGmailSync(scope, f.reader, () => now);
    f.fetcher.mockClear();
    const sink = { commit: vi.fn() };
    await expect(
      advanceGmailSync(
        { ...scope, binding: { ...scope.binding, organizationId: 'other' } },
        cursor,
        f.reader,
        sink,
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      advanceGmailSync(
        { ...scope, consent: { ...scope.consent, historyDays: 90 } },
        cursor,
        f.reader,
        sink,
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(sink.commit).not.toHaveBeenCalled();
  });
  it('expired cursor starts a bounded resync while retaining an explicit coverage gap', async () => {
    const f = readerFixture((url) =>
      url.pathname.endsWith('profile')
        ? { emailAddress: scope.binding.mailbox, historyId: '99' }
        : new Response('', { status: 404 }),
    );
    const cursor = {
      ...(await beginGmailSync(scope, f.reader, () => now)),
      phase: 'history' as const,
    };
    const sink = { commit: vi.fn().mockResolvedValue(undefined) };
    const result = await advanceGmailSync(
      scope,
      cursor,
      f.reader,
      sink,
      () => now + 100 * 86400000,
    );
    expect(result.checkpoint.phase).toBe('backfill');
    expect(result.progress.coverageGaps).toEqual(['window_limited', 'history_expired']);
    expect(result.checkpoint.end - result.checkpoint.start).toBe(90 * 86400000);
  });
  it('does not claim progress on failed durable acceptance and safely repeats the same native page', async () => {
    const f = readerFixture((url) =>
      url.pathname.endsWith('profile')
        ? { emailAddress: scope.binding.mailbox, historyId: '10' }
        : { messages: [{ id: 'same' }, { id: 'same' }] },
    );
    const cursor = await beginGmailSync(scope, f.reader, () => now + 1);
    const delivered = new Set<string>();
    let committed: GmailCheckpoint | null = null;
    let calls = 0;
    // Explicit P14 receipt/CAS double; this proves adapter retry behavior, not durable integration.
    const sink: GmailPageSink = {
      commit: (input) => {
        calls++;
        for (const message of input.messages) delivered.add(message.id);
        committed = input.next;
        if (calls === 1) return Promise.reject(new Error('lost response'));
        return Promise.resolve();
      },
    };
    await expect(advanceGmailSync(scope, cursor, f.reader, sink)).rejects.toThrow('lost response');
    expect(cursor.phase).toBe('backfill');
    const retried = await advanceGmailSync(scope, cursor, f.reader, sink);
    expect(delivered.size).toBe(1);
    expect(retried.checkpoint).toEqual(committed);
  });
  it('refuses looping page tokens instead of completing partial history', async () => {
    const f = readerFixture((url) =>
      url.pathname.endsWith('profile')
        ? { emailAddress: scope.binding.mailbox, historyId: '1' }
        : { messages: [], nextPageToken: 'loop' },
    );
    const sink = { commit: vi.fn().mockResolvedValue(undefined) };
    const first = await beginGmailSync(scope, f.reader, () => now + 1);
    const next = (await advanceGmailSync(scope, first, f.reader, sink)).checkpoint;
    await expect(advanceGmailSync(scope, next, f.reader, sink)).rejects.toMatchObject({
      code: 'limit',
    });
    expect(sink.commit).toHaveBeenCalledTimes(1);
  });
});
