import { describe, expect, it } from 'vitest';
import { asksRecognitionRecheck } from '@/lib/agent/recognition-recheck';

const organizationId = '22222222-2222-4222-a222-222222222222';
const configured = {
  GEMINI_API_KEY: 'synthetic-key',
  GEMINI_PRICE_INPUT_MICROS_PER_MTOK: 300_000,
  GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: 2_500_000,
  CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: `other-org, ${organizationId.toUpperCase()}`,
};

describe('asksRecognitionRecheck', () => {
  it('asks a Helper that is not reading once its workspace can be read', () => {
    expect(
      asksRecognitionRecheck({
        offline: false,
        recognitionReady: false,
        organizationId,
        env: configured,
      }),
    ).toBe(true);
  });

  it.each([
    ['the Helper is reading', { recognitionReady: true }],
    ['an older Helper sends no readiness', { recognitionReady: undefined }],
    ['the Helper is stopping', { offline: true }],
    [
      'this workspace is not switched on',
      { env: { ...configured, CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: 'other-org' } },
    ],
    ['clip reading is not configured', { env: { ...configured, GEMINI_API_KEY: undefined } }],
  ])('does not ask when %s', (_case, change) => {
    expect(
      asksRecognitionRecheck({
        offline: false,
        recognitionReady: false,
        organizationId,
        env: configured,
        ...change,
      }),
    ).toBe(false);
  });
});
