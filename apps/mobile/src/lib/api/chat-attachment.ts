import { File } from 'expo-file-system';
import { z } from 'zod';

import type { SelectedDocument } from '../device/document';
import { createDefaultAuthorizedTransport, type AuthorizedTransport } from './authorized-transport';
import { parseApiErrorResponse } from './client';

export const CHAT_ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024;
const inputMimeSchema = z.enum([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/heic',
  'image/heif',
]);
export const chatAttachmentSchema = z
  .object({
    path: z.string().min(1).max(512),
    mime: z.enum(['application/pdf', 'image/jpeg', 'image/png', 'image/gif', 'image/webp']),
    name: z.string().min(1).max(255),
  })
  .strict();
export type ChatAttachment = z.infer<typeof chatAttachmentSchema>;
const responseSchema = z
  .object({
    ok: z.literal(true),
    data: z.object({ attachment: chatAttachmentSchema, signedUrl: z.string().nullable() }).strict(),
  })
  .strict();

export async function uploadChatAttachment(
  document: SelectedDocument,
  options: Readonly<{
    organizationId: string;
    signal?: AbortSignal;
    transport?: AuthorizedTransport;
    readFile?: (uri: string) => Readonly<{ exists: boolean; size: number }>;
  }>,
): Promise<ChatAttachment> {
  if (!inputMimeSchema.safeParse(document.mimeType).success) {
    throw new Error('Choose a PDF, JPEG, PNG, or HEIC file.');
  }
  const file = (options.readFile ?? ((uri) => new File(uri)))(document.uri);
  if (!file.exists || !Number.isSafeInteger(file.size) || file.size <= 0) {
    throw new Error('This file is empty or no longer available. Choose it again.');
  }
  if (file.size > CHAT_ATTACHMENT_MAX_BYTES) {
    throw new Error('Choose a file smaller than 4 MB.');
  }
  const body = new FormData();
  // React Native multipart files use a URI descriptor; fetch sets the boundary.
  body.append('file', {
    uri: document.uri,
    name: document.name,
    type: document.mimeType,
  } as unknown as Blob);
  const transport = options.transport ?? createDefaultAuthorizedTransport();
  const lease = await transport.request('/api/mobile/chat/attachments', {
    body,
    method: 'POST',
    signal: options.signal,
    timeoutMs: 60_000,
  });
  try {
    if (!lease.response.ok) return await lease.race(parseApiErrorResponse(lease.response));
    const response = responseSchema.parse(await lease.race(lease.response.json()));
    const attachment = response.data.attachment;
    const parts = attachment.path.split('/');
    if (
      parts.length !== 3 ||
      parts[0] !== 'org' ||
      parts[1] !== options.organizationId ||
      !parts[2] ||
      parts[2] === '.' ||
      parts[2] === '..' ||
      /[\\\\%]/.test(attachment.path)
    ) {
      throw new Error('The attachment could not be verified. Choose it again.');
    }
    return attachment;
  } catch (error) {
    lease.throwIfAborted();
    throw error;
  } finally {
    lease.dispose();
  }
}
