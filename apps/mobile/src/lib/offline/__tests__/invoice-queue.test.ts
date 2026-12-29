import type { MobileInvoiceExtraction } from '@procuremate/shared-types';

import type { SelectedDocument } from '../../device/document';
import {
  createInvoiceQueue,
  startInvoiceQueueOrchestrator,
  type InvoiceFileStore,
} from '../invoice-queue';
import type { CaptureQueueStorage } from '../capture-queue';

const scope = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  userId: '22222222-2222-4222-8222-222222222222',
} as const;
const otherScope = {
  organizationId: '33333333-3333-4333-8333-333333333333',
  userId: '44444444-4444-4444-8444-444444444444',
} as const;
const file: SelectedDocument = {
  mimeType: 'application/pdf',
  name: 'delivery.pdf',
  size: 4096,
  uri: 'file:///cache/delivery.pdf',
};
const extraction: MobileInvoiceExtraction = {
  confidence: 0.94,
  filePath: 'org/11111111-1111-4111-8111-111111111111/delivery.pdf',
  invoiceDate: '2026-08-11',
  lineCount: 1,
  lines: [{ amount: 12, description: 'Gloves', quantity: 2, unitPrice: 6 }],
  reconciled: true,
  totalAmount: 12,
  vendorName: 'Supply Co',
};

function harness() {
  let now = 1_000;
  let nextId = 0;
  const storage = memoryStorage();
  const files = memoryFiles();
  const extractInvoice = jest.fn(async () => extraction);
  const create = () =>
    createInvoiceQueue({
      createId: () => `00000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`,
      extractInvoice,
      files,
      now: () => now,
      storage,
    });
  return {
    advanceTo: (value: number) => {
      now = value;
    },
    create,
    extractInvoice,
    files,
    storage,
  };
}

it('persists a scoped invoice before network work and resumes it with one stable upload identity', async () => {
  const { create, extractInvoice, files } = harness();
  const queue = create();
  const queued = await queue.enqueue({ file, scope, source: 'document' });

  await queue.processDue(scope, 'offline');
  expect(extractInvoice).not.toHaveBeenCalled();
  await expect(create().inspect(scope)).resolves.toEqual([queued]);

  await queue.processDue(scope, 'online');

  expect(extractInvoice).toHaveBeenCalledTimes(1);
  expect(extractInvoice).toHaveBeenCalledWith(
    expect.objectContaining({
      mimeType: 'application/pdf',
      name: 'delivery.pdf',
      uri: queued.privateFilePath,
    }),
    expect.objectContaining({
      byteSize: 4096,
      replayId: queued.replayId,
      scope,
    }),
  );
  expect(files.remove).toHaveBeenCalledWith(queued.privateFilePath, scope);
  await expect(queue.inspect(scope)).resolves.toEqual([
    expect.objectContaining({ extraction, replayId: queued.replayId, status: 'ready' }),
  ]);
});

it('keeps failures retryable under the original identity and strictly isolates tenants', async () => {
  const { advanceTo, create, extractInvoice } = harness();
  const queue = create();
  const first = await queue.enqueue({ file, scope, source: 'document' });
  const second = await queue.enqueue({ file, scope: otherScope, source: 'document' });
  extractInvoice.mockRejectedValueOnce(new Error('offline during upload'));

  await queue.processDue(scope, 'online');
  await expect(queue.inspect(scope)).resolves.toEqual([
    expect.objectContaining({ attempts: 1, replayId: first.replayId, status: 'retry_wait' }),
  ]);
  await expect(queue.inspect(otherScope)).resolves.toEqual([second]);
  expect(extractInvoice).toHaveBeenCalledTimes(1);

  advanceTo(6_000);
  await queue.processDue(scope, 'online');
  expect(extractInvoice).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ replayId: first.replayId, scope }),
  );
  await expect(queue.inspect(scope)).resolves.toEqual([
    expect.objectContaining({ status: 'ready' }),
  ]);
  await expect(queue.inspect(otherScope)).resolves.toEqual([second]);
});

it('drains automatically when connectivity returns and purges only the signed-out scope', async () => {
  const { create, extractInvoice, files } = harness();
  const queue = create();
  const queued = await queue.enqueue({ file, scope, source: 'document' });
  await queue.enqueue({ file, scope: otherScope, source: 'document' });
  let listener: ((value: { status: 'online' | 'offline' }) => void) | undefined;
  const orchestrator = await startInvoiceQueueOrchestrator({
    getConnectivity: () => Promise.resolve({ status: 'offline' as const }),
    observeConnectivity: (next) => {
      listener = next;
      return { remove: jest.fn() };
    },
    queue,
    scope,
  });

  listener?.({ status: 'online' });
  await orchestrator.whenIdle();
  expect(extractInvoice).toHaveBeenCalledTimes(1);

  await queue.purgeScope(scope);
  expect(files.purgeScope).toHaveBeenCalledWith(scope);
  await expect(queue.inspect(scope)).resolves.toEqual([]);
  await expect(queue.inspect(otherScope)).resolves.toHaveLength(1);
  expect(files.remove).toHaveBeenCalledWith(queued.privateFilePath, scope);
  orchestrator.remove();
});

function memoryStorage(): CaptureQueueStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => Promise.resolve(values.get(key) ?? null),
    removeItem: (key) => {
      values.delete(key);
      return Promise.resolve();
    },
    setItem: (key, value) => {
      values.set(key, value);
      return Promise.resolve();
    },
  };
}

function memoryFiles(): InvoiceFileStore & {
  persist: jest.MockedFunction<InvoiceFileStore['persist']>;
  purgeScope: jest.MockedFunction<InvoiceFileStore['purgeScope']>;
  remove: jest.MockedFunction<InvoiceFileStore['remove']>;
} {
  const persist = jest.fn<
    ReturnType<InvoiceFileStore['persist']>,
    Parameters<InvoiceFileStore['persist']>
  >(async ({ id, scope: owner }) => ({
    byteSize: 4096,
    privateFilePath: `file:///documents/invoices/${owner.userId}/${owner.organizationId}/${id}.pdf`,
  }));
  return {
    isManaged: (path, owner) =>
      path.startsWith(`file:///documents/invoices/${owner.userId}/${owner.organizationId}/`),
    persist,
    purgeScope: jest.fn<
      ReturnType<InvoiceFileStore['purgeScope']>,
      Parameters<InvoiceFileStore['purgeScope']>
    >(() => Promise.resolve()),
    remove: jest.fn<ReturnType<InvoiceFileStore['remove']>, Parameters<InvoiceFileStore['remove']>>(
      () => Promise.resolve(),
    ),
  };
}
