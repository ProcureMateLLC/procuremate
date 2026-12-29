import { createCaptureFileStore } from '../capture-files';
import { createCaptureQueue } from '../capture-queue';

const scope = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  userId: '22222222-2222-4222-8222-222222222222',
} as const;
const captureId = '33333333-3333-4333-8333-333333333333';

function harness(destinationSize = 4096) {
  const directory = { create: jest.fn(), delete: jest.fn(), exists: false };
  const createDirectory = jest.fn(() => directory);
  const source = {
    copyTo: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn(),
    exists: true,
    size: 4096,
  };
  const destination = {
    copyTo: jest.fn(),
    delete: jest.fn(),
    exists: true,
    size: destinationSize,
  };
  const createFile = jest.fn((uri: string) =>
    uri === 'file:///camera/cache/source.jpg' ? source : destination,
  );
  const store = createCaptureFileStore({
    cacheDirectoryUri: 'file:///camera/cache/',
    createDirectory,
    createFile,
    documentDirectoryUri: 'file:///app/documents/',
  });
  return { createDirectory, createFile, destination, directory, source, store };
}

it('copies a normalized capture into a stable app-private document path', async () => {
  const { createDirectory, source, store } = harness();

  await expect(
    store.persist({
      id: captureId,
      mime: 'image/jpeg',
      scope,
      sourceFilePath: 'file:///camera/cache/source.jpg',
    }),
  ).resolves.toEqual({
    byteSize: 4096,
    privateFilePath: `file:///app/documents/procuremate-capture-queue/22222222-2222-4222-8222-222222222222/11111111-1111-4111-8111-111111111111/${captureId}.jpg`,
  });

  expect(createDirectory).toHaveBeenCalledWith(
    'file:///app/documents/procuremate-capture-queue/22222222-2222-4222-8222-222222222222/11111111-1111-4111-8111-111111111111',
  );
  expect(source.copyTo).toHaveBeenCalledWith(
    `file:///app/documents/procuremate-capture-queue/22222222-2222-4222-8222-222222222222/11111111-1111-4111-8111-111111111111/${captureId}.jpg`,
    { overwrite: false },
  );
  expect(source.delete).toHaveBeenCalledTimes(1);
});

it('preserves a selected video frame when queue metadata cannot be saved', async () => {
  const { destination, source, store } = harness();
  source.delete.mockImplementation(() => {
    source.exists = false;
  });
  destination.delete.mockImplementation(() => {
    destination.exists = false;
  });
  const queue = createCaptureQueue({
    createId: () => captureId,
    files: store,
    now: () => 1000,
    storage: {
      getItem: async () => null,
      setItem: async () => {
        throw new Error('Storage is full');
      },
      removeItem: jest.fn(),
    },
    uploadCapture: jest.fn(),
  });
  await expect(
    queue.enqueue({
      context: { kind: 'capture_analysis', roomId: captureId, source: 'camera' },
      mime: 'image/jpeg',
      scope,
      sourceFilePath: 'file:///camera/cache/source.jpg',
      preserveSource: true,
    }),
  ).rejects.toThrow('Storage is full');
  expect(source.exists).toBe(true);
  expect(source.delete).not.toHaveBeenCalled();
  expect(destination.exists).toBe(false);
});

it.each([0, 8 * 1024 * 1024 + 1])(
  'removes and rejects an empty or oversized persisted capture (%s bytes)',
  async (size) => {
    const { destination, store } = harness(size);

    await expect(
      store.persist({
        id: captureId,
        mime: 'image/jpeg',
        scope,
        sourceFilePath: 'file:///camera/cache/source.jpg',
      }),
    ).rejects.toThrow('Capture file is empty or too large');
    expect(destination.delete).toHaveBeenCalledTimes(1);
  },
);

it('recognizes only generated capture paths as managed', () => {
  const { store } = harness();
  const privateFilePath = `file:///app/documents/procuremate-capture-queue/22222222-2222-4222-8222-222222222222/11111111-1111-4111-8111-111111111111/${captureId}.jpg`;
  expect(store.isManaged(privateFilePath, scope)).toBe(true);
  expect(
    store.isManaged(privateFilePath, {
      organizationId: '33333333-3333-4333-8333-333333333333',
      userId: scope.userId,
    }),
  ).toBe(false);
  expect(
    store.isManaged('file:///app/documents/procuremate-capture-queue/../secret.jpg', scope),
  ).toBe(false);
  expect(
    store.isManaged(
      'file:///app/documents/procuremate-capture-queue/user/org/%2e%2e%2fsecret.jpg',
      scope,
    ),
  ).toBe(false);
  expect(store.isManaged('file:///app/documents/other/user-file.jpg', scope)).toBe(false);
});

it('deletes only a managed private file and is idempotent when it is already gone', async () => {
  const { createFile, destination, store } = harness();
  const privateFilePath = `file:///app/documents/procuremate-capture-queue/22222222-2222-4222-8222-222222222222/11111111-1111-4111-8111-111111111111/${captureId}.jpg`;

  await store.remove(privateFilePath, scope);
  expect(destination.delete).toHaveBeenCalledTimes(1);

  destination.exists = false;
  await store.remove(privateFilePath, scope);
  expect(destination.delete).toHaveBeenCalledTimes(1);

  await expect(store.remove('file:///app/documents/other/user-file.jpg', scope)).rejects.toThrow(
    'Capture file is outside app-private queue storage',
  );
  expect(createFile).not.toHaveBeenCalledWith('file:///app/documents/other/user-file.jpg');
});

it('recursively purges the exact app-private scope directory, including orphan files', async () => {
  const { createDirectory, directory, store } = harness();
  directory.exists = true;

  await store.purgeScope(scope);

  expect(createDirectory).toHaveBeenCalledWith(
    'file:///app/documents/procuremate-capture-queue/22222222-2222-4222-8222-222222222222/11111111-1111-4111-8111-111111111111',
  );
  expect(directory.delete).toHaveBeenCalledTimes(1);
});

it.each([
  { organizationId: '..', userId: scope.userId },
  { organizationId: '%2e%2e', userId: scope.userId },
  { organizationId: scope.organizationId, userId: '.' },
  { organizationId: scope.organizationId, userId: 'user/slash' },
])('rejects invalid scope components without broadening recursive deletion', async (badScope) => {
  const { createDirectory, directory, store } = harness();
  directory.exists = true;

  await expect(store.purgeScope(badScope)).rejects.toThrow('Capture scope is invalid');
  expect(createDirectory).not.toHaveBeenCalled();
  expect(directory.delete).not.toHaveBeenCalled();
});

it('rejects cache-prefix traversal without copying or deleting the normalized source', async () => {
  const { createFile, source, store } = harness();

  await expect(
    store.persist({
      id: captureId,
      mime: 'image/jpeg',
      scope,
      sourceFilePath: 'file:///camera/cache/../documents/other.jpg',
    }),
  ).rejects.toThrow('Capture path is invalid');
  expect(source.delete).not.toHaveBeenCalled();
  expect(createFile).not.toHaveBeenCalledWith('file:///camera/cache/../documents/other.jpg');
});
