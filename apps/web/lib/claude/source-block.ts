// apps/web/lib/claude/source-block.ts
export type SourceBlock =
  | { type: 'document'; source: { type: 'base64'; media_type: 'application/pdf'; data: string } }
  | {
      type: 'image';
      source: {
        type: 'base64';
        media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
        data: string;
      };
    };

const SUPPORTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** Build a Claude vision content block from base64 data. Throws on unsupported MIME. */
export function buildSourceBlock(dataBase64: string, mimeType: string): SourceBlock {
  if (mimeType === 'application/pdf') {
    return {
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: dataBase64 },
    };
  }
  if (!SUPPORTED_IMAGE_TYPES.has(mimeType)) {
    throw new Error(`Unsupported MIME type for Claude vision: ${mimeType}`);
  }
  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: mimeType as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp',
      data: dataBase64,
    },
  };
}
