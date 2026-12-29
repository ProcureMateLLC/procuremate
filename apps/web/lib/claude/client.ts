import Anthropic from '@anthropic-ai/sdk';

let _client: Anthropic | null = null;

export function getAnthropic(): Anthropic {
  _client ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return _client;
}

export const PRIMARY_MODEL = process.env.ANTHROPIC_PRIMARY_MODEL ?? 'claude-sonnet-4-6';
export const ESCALATION_MODEL = process.env.ANTHROPIC_ESCALATION_MODEL ?? 'claude-opus-4-8';
/** Fast/cheap model for high-volume tasks: price research, classification. */
export const FAST_MODEL = process.env.ANTHROPIC_FAST_MODEL ?? 'claude-haiku-4-5-20251001';

/**
 * Model for manual shelf photos and invoice OCR, kept separate from text calls
 * (Argus chat, pricing, vendor research). Defaults to PRIMARY_MODEL until an
 * operator sets ANTHROPIC_VISION_MODEL. A model choice alone does not establish
 * counting accuracy; that requires labelled samples. Camera action clips use
 * the separate Gemini reader.
 */
export const VISION_MODEL = process.env.ANTHROPIC_VISION_MODEL ?? PRIMARY_MODEL;
