import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ create: vi.fn(), recordAiUsage: vi.fn() }));
vi.mock('@/lib/claude/client', () => ({
  getAnthropic: () => ({ messages: { create: mocks.create } }),
  VISION_MODEL: 'configured-vision-model',
}));
vi.mock('@/lib/ai-credit/record', () => ({ recordAiUsage: mocks.recordAiUsage }));

import { parseShelfItems, ShelfParseEmptyError, ShelfParseIncompleteError } from '../shelf-parse';
import { buildPhotoParsePrompt } from '@/lib/claude/prompts';

const input = {
  base64: 'cGhvdG8=',
  caller: 'test:shelf-read',
  mime: 'image/webp' as const,
  organizationId: 'org-1',
  vertical: 'medical_clinic' as const,
};
const reply = (text: string, stopReason = 'end_turn') => ({
  model: 'billed-vision-model',
  usage: { input_tokens: 100, output_tokens: 20 },
  content: [{ type: 'text', text }],
  stop_reason: stopReason,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recordAiUsage.mockResolvedValue(undefined);
});

describe('parseShelfItems', () => {
  it('uses the real MIME and vertical prompt, and meters the model that answered', async () => {
    mocks.create.mockResolvedValue(
      reply(
        JSON.stringify({
          items: [
            {
              name: 'Gloves',
              quantity: null,
              unit: 'box',
              visible_codes: ['0012345678905'],
              observed_units: [],
              count_confidence: 'high',
              region_box: [10, 20, 300, 400],
              appearance_box: [100, 100, 200, 200],
            },
          ],
        }),
      ),
    );
    const result = await parseShelfItems(input);
    expect(result).toMatchObject({
      engine: 'claude',
      items: [
        {
          name: 'Gloves',
          quantity: null,
          count_confidence: 'low',
          visible_codes: ['0012345678905'],
          region_box: [10, 20, 300, 400],
        },
      ],
    });
    for (const item of result.items) expect(item).not.toHaveProperty('appearance_box');
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'configured-vision-model',
        metadata: { user_id: 'test:shelf-read' },
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/webp', data: 'cGhvdG8=' },
              },
              { type: 'text', text: buildPhotoParsePrompt('medical_clinic') },
            ],
          },
        ],
      }),
      { timeout: 80_000, maxRetries: 0 },
    );
    expect(mocks.recordAiUsage).toHaveBeenCalledWith({
      orgId: 'org-1',
      model: 'billed-vision-model',
      kind: 'vision',
      usage: { input_tokens: 100, output_tokens: 20 },
    });
  });

  it('allows an explicit empty shelf without automatically paying for another read', async () => {
    mocks.create.mockResolvedValue(reply('{"items":[]}'));
    await expect(parseShelfItems(input)).resolves.toEqual({ engine: 'claude', items: [] });
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    'not JSON',
    '{"items":[{"name":"Soap"},{"name":',
    '{"items":null}',
    '{"items":[{"quantity":2}]}',
  ])(
    'rejects malformed or partial responses instead of reporting an empty/partial shelf: %s',
    async (text) => {
      mocks.create.mockResolvedValue(reply(text));
      await expect(parseShelfItems(input)).rejects.toBeInstanceOf(ShelfParseEmptyError);
      expect(mocks.create).toHaveBeenCalledTimes(1);
      expect(mocks.recordAiUsage).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects token-limit truncation even if the returned JSON happens to close', async () => {
    mocks.create.mockResolvedValue(reply('{"items":[{"name":"Soap","quantity":1}]}', 'max_tokens'));
    await expect(parseShelfItems(input)).rejects.toBeInstanceOf(ShelfParseIncompleteError);
    expect(mocks.recordAiUsage).toHaveBeenCalledTimes(1);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it('rejects a response with no text and still records its paid usage', async () => {
    mocks.create.mockResolvedValue({ ...reply(''), content: [] });
    await expect(parseShelfItems(input)).rejects.toBeInstanceOf(ShelfParseEmptyError);
    expect(mocks.recordAiUsage).toHaveBeenCalledTimes(1);
  });
});
