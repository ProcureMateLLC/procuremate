import { Directory, File, Paths } from 'expo-file-system';

import type { CaptureFileStore } from './capture-queue';
import { assertCaptureId, assertCaptureScope } from './capture-validation';

const CAPTURE_MAX_BYTES = 8 * 1024 * 1024;
const CAPTURE_DIRECTORY = 'procuremate-capture-queue';

type FileHandle = Readonly<{
  copyTo(destinationUri: string, options: Readonly<{ overwrite: false }>): Promise<void>;
  delete(): void;
  exists: boolean;
  size: number;
}>;

type DirectoryHandle = Readonly<{
  create(options: Readonly<{ idempotent: true; intermediates: true }>): void;
  delete(): void;
  exists: boolean;
}>;

export function createCaptureFileStore({
  cacheDirectoryUri,
  createDirectory,
  createFile,
  documentDirectoryUri,
}: Readonly<{
  cacheDirectoryUri: string;
  createDirectory: (uri: string) => DirectoryHandle;
  createFile: (uri: string) => FileHandle;
  documentDirectoryUri: string;
}>): CaptureFileStore {
  const root = canonicalFileUri(join(documentDirectoryUri, CAPTURE_DIRECTORY));
  const cacheRoot = canonicalFileUri(cacheDirectoryUri);

  const scopeDirectory = (scope: Parameters<CaptureFileStore['isManaged']>[1]) => {
    assertCaptureScope(scope);
    const userDirectory = canonicalFileUri(join(root, scope.userId));
    assertImmediateDescendant(userDirectory, root);
    const candidate = canonicalFileUri(join(userDirectory, scope.organizationId));
    assertImmediateDescendant(candidate, userDirectory);
    return candidate;
  };

  const isManaged = (
    privateFilePath: string,
    scope: Parameters<CaptureFileStore['isManaged']>[1],
  ): boolean => {
    try {
      const parent = scopeDirectory(scope);
      const candidate = canonicalFileUri(privateFilePath);
      assertImmediateDescendant(candidate, parent);
      const fileName = candidate.slice(parent.length + 1);
      return isCaptureJpegName(fileName);
    } catch {
      return false;
    }
  };

  return {
    isManaged,
    persist: async ({ id, mime, scope, sourceFilePath, preserveSource = false }) => {
      assertCaptureScope(scope);
      assertCaptureId(id);
      if (mime !== 'image/jpeg') throw new Error('Capture file identity is invalid');

      const sourceUri = canonicalFileUri(sourceFilePath);
      if (!isDescendant(sourceUri, cacheRoot)) {
        throw new Error('Capture source is outside the app cache');
      }
      const parent = scopeDirectory(scope);
      const directory = createDirectory(parent);
      if (!directory.exists) directory.create({ idempotent: true, intermediates: true });

      const privateFilePath = canonicalFileUri(join(parent, `${id}.jpg`));
      assertImmediateDescendant(privateFilePath, parent);
      const source = createFile(sourceUri);
      if (!source.exists || source.size <= 0) throw new Error('Capture source is unavailable');
      const destination = createFile(privateFilePath);
      await source.copyTo(privateFilePath, { overwrite: false });
      if (
        !destination.exists ||
        !Number.isSafeInteger(destination.size) ||
        destination.size <= 0 ||
        destination.size > CAPTURE_MAX_BYTES
      ) {
        if (destination.exists) destination.delete();
        throw new Error('Capture file is empty or too large');
      }

      try {
        if (!preserveSource) source.delete();
      } catch (error) {
        destination.delete();
        throw new Error('Capture source cleanup could not finish', { cause: error });
      }

      return { byteSize: destination.size, privateFilePath };
    },
    purgeScope: async (scope) => {
      const candidate = scopeDirectory(scope);
      const directory = createDirectory(candidate);
      if (directory.exists) directory.delete();
    },
    remove: async (privateFilePath, scope) => {
      if (!isManaged(privateFilePath, scope)) {
        throw new Error('Capture file is outside app-private queue storage');
      }
      const file = createFile(canonicalFileUri(privateFilePath));
      if (file.exists) file.delete();
    },
  };
}

function canonicalFileUri(value: string): string {
  if (
    value.includes('\\') ||
    value.includes('\0') ||
    /%(?:2e|2f|5c)/i.test(value) ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    rawSegments(value).some((segment) => segment === '.' || segment === '..')
  ) {
    throw new Error('Capture path is invalid');
  }
  const parsed = new URL(value);
  if (
    parsed.protocol !== 'file:' ||
    parsed.hostname !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error('Capture path is invalid');
  }
  return parsed.toString().replace(/\/$/, '');
}

function rawSegments(value: string): string[] {
  return value.slice('file://'.length).split('/');
}

function assertImmediateDescendant(candidate: string, parent: string): void {
  if (!candidate.startsWith(`${parent}/`) || candidate.slice(parent.length + 1).includes('/')) {
    throw new Error('Capture path is outside its owner directory');
  }
}

function isDescendant(candidate: string, parent: string): boolean {
  return candidate.startsWith(`${parent}/`) && candidate.length > parent.length + 1;
}

function isCaptureJpegName(fileName: string): boolean {
  if (!fileName.endsWith('.jpg')) return false;
  const id = fileName.slice(0, -4);
  try {
    assertCaptureId(id);
    return true;
  } catch {
    return false;
  }
}

function join(...segments: string[]): string {
  return segments
    .map((segment, index) => (index === 0 ? stripTrailingSlash(segment) : stripSlashes(segment)))
    .join('/');
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function stripSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, '');
}

export function createDefaultCaptureFileStore(): CaptureFileStore {
  return createCaptureFileStore({
    cacheDirectoryUri: Paths.cache.uri,
    createDirectory: (uri) => {
      const directory = new Directory(uri);
      return {
        create: (options) => directory.create(options),
        delete: () => directory.delete(),
        get exists() {
          return directory.exists;
        },
      };
    },
    createFile: (uri) => {
      const file = new File(uri);
      return {
        copyTo: (destinationUri, options) => file.copy(new File(destinationUri), options),
        delete: () => file.delete(),
        get exists() {
          return file.exists;
        },
        get size() {
          return file.size;
        },
      };
    },
    documentDirectoryUri: Paths.document.uri,
  });
}
