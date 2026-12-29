import type { z } from 'zod';

import type { ApiClient } from '../client';
import { analyzeScanUpload } from '../scan';

function clientFor(payload: unknown) {
  return {
    request: jest.fn(async (_path: string, schema: z.ZodType<unknown>) => schema.parse(payload)),
  } as unknown as Pick<ApiClient, 'request'> & { request: jest.Mock };
}

it.each(['claude', 'roboflow'] as const)(
  'reads %s analysis without losing unknown counts, including historical cached replies',
  async (engine) => {
    const reading = {
      engine,
      items: [
        {
          name: 'Gloves',
          quantity: null,
          unit: 'box',
          brand: null,
          codes: ['012345678905'],
          countConfidence: 'low',
          suggestion: null,
        },
      ],
    };
    const client = clientFor(reading);
    const signal = new AbortController().signal;
    await expect(
      analyzeScanUpload(
        { uploadKey: 'org/scan.jpg', idempotencyKey: 'capture-id', roomId: 'room-id' },
        { client, signal },
      ),
    ).resolves.toEqual(reading);
    expect(client.request).toHaveBeenCalledWith(
      '/api/mobile/scan/analyze?room_id=room-id',
      expect.anything(),
      {
        body: { upload_key: 'org/scan.jpg' },
        idempotencyKey: 'capture-id',
        method: 'POST',
        signal,
        timeoutMs: 300_000,
      },
    );
  },
);
