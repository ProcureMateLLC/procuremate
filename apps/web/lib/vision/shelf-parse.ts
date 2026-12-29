import type { Vertical } from '@procuremate/shared-types';
import { recordAiUsage } from '@/lib/ai-credit/record';
import { getAnthropic, VISION_MODEL } from '@/lib/claude/client';
import { logger } from '@/lib/logger';
import { parseItemsJson, type ParsedItemRow } from '@/lib/claude/parse-items-json';
import { buildPhotoParsePrompt } from '@/lib/claude/prompts';

/**
 * Shared, metered Claude Vision reader for deliberate shelf-photo uploads.
 * Web, batch and native scans use this same prompt, parser and usage accounting.
 */

/** Raised when Claude returns no text block; callers map this to a 502. */
export class ShelfParseEmptyError extends Error {
  constructor() {
    super('Empty AI response');
    this.name = 'ShelfParseEmptyError';
  }
}

/** A partial shelf must never look like a complete successful reading. */
export class ShelfParseIncompleteError extends Error {
  constructor() {
    super('The photo contains too much to read at once. Retake it in smaller sections.');
    this.name = 'ShelfParseIncompleteError';
  }
}

export interface ShelfParseResult {
  items: ParsedItemRow[];
  engine: 'claude';
}

export async function parseShelfItems(
  input: Readonly<{
    base64: string;
    /** Usage-log tag identifying the calling surface, e.g. `web:photo-parse`. */
    caller: string;
    mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
    organizationId: string;
    vertical: Vertical;
  }>,
): Promise<ShelfParseResult> {
  const response = await getAnthropic().messages.create(
    {
      model: VISION_MODEL,
      // Headroom for the per-unit enumeration (observed_units): a dense shelf
      // (~35 products) overran the old 2048 cap, and the truncated JSON parsed
      // to zero items — shown to the user as "Argus couldn't find any items".
      max_tokens: 8192,
      metadata: { user_id: input.caller },
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: input.mime, data: input.base64 },
            },
            { type: 'text', text: buildPhotoParsePrompt(input.vertical) },
          ],
        },
      ],
    },
    {
      // At most three waves of four frames fit below the batch route's 300s
      // ceiling. A timeout must not trigger another paid image read automatically.
      timeout: 80_000,
      maxRetries: 0,
    },
  );
  await recordAiUsage({
    orgId: input.organizationId,
    model: response.model,
    kind: 'vision',
    usage: response.usage,
  });

  if (response.stop_reason === 'max_tokens') {
    logger.warn('shelf parse hit max_tokens — response truncated', {
      subsystem: 'web:vision',
      caller: input.caller,
      orgId: input.organizationId,
      model: response.model,
    });
    throw new ShelfParseIncompleteError();
  }
  const text = response.content.find((block) => block.type === 'text');
  if (text?.type !== 'text') throw new ShelfParseEmptyError();
  try {
    return { ...parseItemsJson(text.text, { requireComplete: true }), engine: 'claude' };
  } catch {
    throw new ShelfParseEmptyError();
  }
}
