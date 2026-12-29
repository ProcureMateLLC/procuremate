import { vi } from 'vitest';
import { createGmailReader } from '../read';
import type { GmailSyncScope } from '../sync';
import { consent, session, now } from './fixture';

export const scope: GmailSyncScope = {
  binding: {
    organizationId: session.organizationId,
    connectionId: '33333333-3333-4333-8333-333333333333',
    mailbox: 'accounts@example.test',
  },
  consent,
  authorizedAt: now,
};
export const plainPart = (text = 'Invoice FIX-100 dated 2025-02-28 total USD100.00') => ({
  partId: '1',
  mimeType: 'text/plain',
  filename: '',
  body: { size: Buffer.byteLength(text), data: Buffer.from(text).toString('base64url') },
});
export function mailFixture(subject = 'Invoice FIX-100') {
  return {
    id: 'mail1',
    historyId: '9007199254740994',
    internalDate: String(now),
    labelIds: ['INBOX'],
    payload: {
      partId: '',
      mimeType: 'multipart/mixed',
      body: { size: 0 },
      headers: [
        { name: 'Subject', value: subject },
        { name: 'From', value: 'Fixture Supplier <supplier@example.test>' },
      ],
      parts: [plainPart()] as unknown[],
    },
  };
}
export function readerFixture(handler: (url: URL) => unknown = () => mailFixture()) {
  const access = vi.fn().mockResolvedValue('fixture-only-access');
  const fetcher = vi.fn<typeof fetch>().mockImplementation((input) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const output = handler(url);
    return Promise.resolve(
      output instanceof Response ? output : new Response(JSON.stringify(output)),
    );
  });
  const sleep = vi.fn().mockResolvedValue(undefined);
  return {
    reader: createGmailReader(scope.binding, access, { fetch: fetcher, sleep, now: () => now }),
    fetcher,
    access,
    sleep,
  };
}
