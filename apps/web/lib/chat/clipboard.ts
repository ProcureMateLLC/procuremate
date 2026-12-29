/**
 * Clipboard → chat attachment. Pure: takes the shape of a `ClipboardEvent`'s
 * `DataTransfer` and returns the file Argus should stage, or null to let the
 * browser paste normally.
 *
 * Shared by both Argus composers (the top search bar and the `/ai` conversation)
 * so paste, the paperclip picker, and the server route agree on what a chat
 * attachment is.
 */

/** MIME types Argus accepts — mirrors ALLOWED in app/api/chat/attachments/route.ts. */
const CHAT_ATTACHMENT_MIME = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/webp',
] as const;

/** `accept` attribute for the hidden file inputs. */
export const CHAT_ATTACHMENT_ACCEPT = CHAT_ATTACHMENT_MIME.join(',');

/** Matches the size the attachment route will take without direct-to-Storage. */
export const CHAT_ATTACHMENT_MAX_BYTES = 15 * 1024 * 1024;

const ALLOWED = new Set<string>(CHAT_ATTACHMENT_MIME);

const EXTENSION: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/webp': 'webp',
};

/** The slice of `DataTransfer` we read — structural so tests need no jsdom shim. */
export interface ClipboardLike {
  files?: ArrayLike<File> | null;
  items?: ArrayLike<{ kind: string; type: string; getAsFile: () => File | null }> | null;
  getData?: (format: string) => string;
}

/**
 * The attachment to stage from a paste, or null when the paste is ordinary
 * content the browser should handle itself.
 *
 * Text wins over a file when the clipboard carries both. Copying cells from
 * Excel or Google Sheets puts a rendered PNG on the clipboard alongside the
 * text — and pasting a stock list into Argus is a core workflow, so hijacking
 * that into an image upload would be a regression, not a feature.
 */
export function attachmentFromClipboard(data: ClipboardLike | null | undefined): File | null {
  if (!data) return null;
  if (data.getData?.('text/plain')?.trim()) return null;

  const file = firstFile(data);
  if (!file || !ALLOWED.has(file.type)) return null;
  return renamePasted(file);
}

function firstFile(data: ClipboardLike): File | null {
  // `files` is the direct path (screenshots, files copied from Finder/Explorer).
  // Safari populates only `items` in some versions, so fall back to those.
  const files = data.files;
  if (files && files.length > 0 && files[0]) return files[0];

  const items = data.items;
  if (!items) return null;
  for (const item of Array.from(items)) {
    if (item.kind !== 'file') continue;
    const asFile = item.getAsFile();
    if (asFile) return asFile;
  }
  return null;
}

/**
 * Clipboard bitmaps arrive nameless or as a bare "image.png", which reads as a
 * mystery file in the attachment chip and in the invoice's audit trail. Give
 * them a name that says where they came from; leave real filenames alone.
 */
function renamePasted(file: File): File {
  const name = file.name.trim();
  if (name && name !== 'image.png' && name !== 'blob') return file;
  const ext = EXTENSION[file.type] ?? 'png';
  return new File([file], `pasted-image.${ext}`, {
    type: file.type,
    lastModified: file.lastModified,
  });
}
