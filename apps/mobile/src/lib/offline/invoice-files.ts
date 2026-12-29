import { Directory, File, Paths } from 'expo-file-system';

import type { InvoiceUploadMime } from '../api/invoice-intake';
import type { InvoiceFileStore } from './invoice-queue';
import { assertCaptureId, assertCaptureScope } from './capture-validation';

const INVOICE_MAX_BYTES = 25 * 1024 * 1024;
const INVOICE_DIRECTORY = 'procuremate-invoice-queue';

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

function createInvoiceFileStore({
  cacheDirectoryUri,
  createDirectory,
  createFile,
  documentDirectoryUri,
}: Readonly<{
  cacheDirectoryUri: string;
  createDirectory: (uri: string) => DirectoryHandle;
  createFile: (uri: string) => FileHandle;
  documentDirectoryUri: string;
}>): InvoiceFileStore {
  const root = canonicalFileUri(join(documentDirectoryUri, INVOICE_DIRECTORY));
  const cacheRoot = canonicalFileUri(cacheDirectoryUri);
  const scopeDirectory = (scope: Parameters<InvoiceFileStore['isManaged']>[1]) => {
    assertCaptureScope(scope);
    const userDirectory = canonicalFileUri(join(root, scope.userId));
    assertImmediateDescendant(userDirectory, root);
    const candidate = canonicalFileUri(join(userDirectory, scope.organizationId));
    assertImmediateDescendant(candidate, userDirectory);
    return candidate;
  };
  const isManaged = (
    privateFilePath: string,
    scope: Parameters<InvoiceFileStore['isManaged']>[1],
  ) => {
    try {
      const parent = scopeDirectory(scope);
      const candidate = canonicalFileUri(privateFilePath);
      assertImmediateDescendant(candidate, parent);
      return /^[0-9a-f-]+\.(?:pdf|jpg|png|heic|heif)$/.test(candidate.slice(parent.length + 1));
    } catch {
      return false;
    }
  };

  return {
    isManaged,
    persist: async ({ id, mimeType, scope, sourceFilePath }) => {
      assertCaptureScope(scope);
      assertCaptureId(id);
      const sourceUri = canonicalFileUri(sourceFilePath);
      if (!isDescendant(sourceUri, cacheRoot))
        throw new Error('Invoice source is outside app cache');
      const parent = scopeDirectory(scope);
      const directory = createDirectory(parent);
      if (!directory.exists) directory.create({ idempotent: true, intermediates: true });
      const privateFilePath = canonicalFileUri(join(parent, `${id}.${extensionForMime(mimeType)}`));
      assertImmediateDescendant(privateFilePath, parent);
      const source = createFile(sourceUri);
      if (!source.exists || source.size <= 0) throw new Error('Invoice source is unavailable');
      const destination = createFile(privateFilePath);
      await source.copyTo(privateFilePath, { overwrite: false });
      if (
        !destination.exists ||
        !Number.isSafeInteger(destination.size) ||
        destination.size <= 0 ||
        destination.size > INVOICE_MAX_BYTES
      ) {
        if (destination.exists) destination.delete();
        throw new Error('Invoice file is empty or larger than 25 MB');
      }
      try {
        source.delete();
      } catch (error) {
        destination.delete();
        throw new Error('Invoice source cleanup could not finish', { cause: error });
      }
      return { byteSize: destination.size, privateFilePath };
    },
    purgeScope: async (scope) => {
      const directory = createDirectory(scopeDirectory(scope));
      if (directory.exists) directory.delete();
    },
    remove: async (privateFilePath, scope) => {
      if (!isManaged(privateFilePath, scope)) {
        throw new Error('Invoice file is outside app-private queue storage');
      }
      const file = createFile(canonicalFileUri(privateFilePath));
      if (file.exists) file.delete();
    },
  };
}

function extensionForMime(mime: InvoiceUploadMime): string {
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/png') return 'png';
  if (mime === 'image/heic') return 'heic';
  return 'heif';
}

function canonicalFileUri(value: string): string {
  if (
    value.includes('\\') ||
    value.includes('\0') ||
    /%(?:2e|2f|5c)/i.test(value) ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    value
      .slice('file://'.length)
      .split('/')
      .some((segment) => segment === '.' || segment === '..')
  ) {
    throw new Error('Invoice path is invalid');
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
    throw new Error('Invoice path is invalid');
  }
  return parsed.toString().replace(/\/$/, '');
}

function assertImmediateDescendant(candidate: string, parent: string): void {
  if (!candidate.startsWith(`${parent}/`) || candidate.slice(parent.length + 1).includes('/')) {
    throw new Error('Invoice path is outside its owner directory');
  }
}

function isDescendant(candidate: string, parent: string): boolean {
  return candidate.startsWith(`${parent}/`) && candidate.length > parent.length + 1;
}

function join(...segments: string[]): string {
  return segments
    .map((segment, index) =>
      index === 0 ? segment.replace(/\/+$/, '') : segment.replace(/^\/+|\/+$/g, ''),
    )
    .join('/');
}

export function createDefaultInvoiceFileStore(): InvoiceFileStore {
  return createInvoiceFileStore({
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
