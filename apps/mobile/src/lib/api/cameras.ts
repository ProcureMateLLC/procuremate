import type { MobileCamera, MobileCameraStatus, MobileHelperLine } from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

/**
 * The server's camera status, exactly as shaped (`.strict()` at every level):
 * the camera runtime's line with the web card's own words and tone — or
 * `null` when the web hides that card from this session — one row per
 * visible camera with the hub's watch pill and counts, the coverage line, and
 * whether the deployment is recording anything at all. The phone decides
 * nothing here — state, tone, coverage and every count come from the web's
 * `buildCameraHub` — and nothing about how a camera is reached (no identity,
 * no address, no credential) is part of the contract, so a server that ever
 * sent one would be refused rather than shown.
 */
const mobileHelperStateSchema = z.enum([
  'not_installed',
  'online',
  'offline',
  'update_required',
  'revoked',
]);
const mobileHelperToneSchema = z.enum(['is-pos', 'is-aqua', 'is-warn']);
const mobileCameraStateSchema = z.enum([
  'connected',
  'monitoring',
  'paused',
  'needs_setup',
  'error',
]);
const mobileWatchPillToneSchema = z.enum(['is-pos', 'is-aqua', 'is-warn', 'is-err']).nullable();

const mobileHelperLineSchema: z.ZodType<MobileHelperLine> = z
  .object({
    state: mobileHelperStateSchema,
    tone: mobileHelperToneSchema,
    label: z.string().min(1),
    title: z.string().min(1),
    description: z.string().min(1),
    version: z.string().nullable(),
    lastSeenAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();

const mobileCameraSchema: z.ZodType<MobileCamera> = z
  .object({
    id: z.string().uuid(),
    label: z.string().min(1),
    roomId: z.string().uuid().nullable(),
    roomName: z.string().min(1).nullable(),
    state: mobileCameraStateSchema,
    pill: z.object({ label: z.string().min(1), tone: mobileWatchPillToneSchema }).strict(),
    lastSeenAt: z.string().datetime({ offset: true }).nullable(),
    latestEventAt: z.string().datetime({ offset: true }).nullable(),
    pendingReviewCount: z.number().int().nonnegative(),
    unrecognizedCount: z.number().int().nonnegative(),
    lastError: z.string().min(1).nullable(),
  })
  .strict();

export const mobileCameraStatusSchema: z.ZodType<MobileCameraStatus> = z
  .object({
    generatedAt: z.string().datetime({ offset: true }),
    helper: mobileHelperLineSchema.nullable(),
    cameras: z.array(mobileCameraSchema),
    coverage: z
      .object({
        watching: z.number().int().nonnegative(),
        attention: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
      })
      .strict(),
    totalPendingReviews: z.number().int().nonnegative(),
    inferenceDisabled: z.boolean(),
  })
  .strict();

export function loadCameraStatus({
  client = defaultCamerasClient,
  signal,
}: MobileReadOptions = {}): Promise<MobileCameraStatus> {
  return client.get('/api/mobile/cameras', mobileCameraStatusSchema, { signal });
}

const defaultCamerasClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};

export function assignCamera(cameraId: string, roomId: string) {
  return apiRequest(
    '/api/mobile/cameras',
    z.object({ cameraId: z.string().uuid(), roomId: z.string().uuid() }).strict(),
    {
      method: 'PATCH',
      body: { cameraId, roomId },
    },
  );
}
