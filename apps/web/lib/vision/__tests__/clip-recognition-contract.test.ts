import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getEnv, resetEnvCache } from '@/lib/env';
import { completeStructured } from '@/lib/gemini/client';
import {
  CLIP_RECOGNITION_CONTRACT,
  ClipReadingMalformedError,
  MAX_CLIP_FRAMES,
  MAX_CLIP_FRAME_B64_CHARS,
  clipModelId,
  clipPolicyId,
  clipPrompt,
  clipReadingRequest,
  parseClipReading,
} from '../clip-recognition';
import { CLIP_POLICY_VARIANTS, type ClipPolicyVariant } from '../clip-recognition-variants';

/**
 * The camera evaluation (`agent/scripts/evaluate_gemini_clip.py`) reads clips
 * with exactly what production sends. Python cannot import this module, so it
 * reads a committed JSON instead: `fixtures/camera/clip-recognition-contract.json`.
 * This test rebuilds that file from the route's own request builder and the
 * Gemini client's own request body, and fails when the committed one differs.
 * It does the same for each eval-only variant (`clip-recognition-variants.ts`),
 * one file each under `fixtures/camera/variants/` with an index of them, which
 * `--contract-variant` reads; production never sends one.
 *
 * After a deliberate change to the prompt, schema, settings or default model,
 * regenerate them with `npm --workspace @procuremate/web run contract:clip`.
 * `agent/tests/test_clip_contract.py` pins the prompt's hash (`PROMPT_SHA256`),
 * so the same change also asks whoever owns the evaluation to run it again and
 * re-pin.
 */

const CONTRACT = '../../../../../fixtures/camera/clip-recognition-contract.json';
const VARIANTS = '../../../../../fixtures/camera/variants';
const REGENERATE = 'npm --workspace @procuremate/web run contract:clip';
// 0.25 and 1.25 are exact ties at one decimal, which JavaScript's toFixed
// rounds up and Python's format rounds to even; 0.35 is just below its tie.
const FRAMES = [
  { t: 0, jpeg_b64: 'AAAA' },
  { t: 0.25, jpeg_b64: 'BBBB' },
  { t: 0.35, jpeg_b64: 'CCCC' },
  { t: 1.25, jpeg_b64: 'DDDD' },
];
// The helper's ClipConfig sampling, as it states it on the wire.
const SAMPLING = { every_s: 0.25, max_edge: 768, jpeg_quality: 80 };
// A reach window whose ends are the same ties as the frames', in their clock.
const REACH = { entry_s: 0.25, exit_s: 1.25 };
// Just enough for the env schema to resolve its defaults (the default model).
const ENV = {
  NODE_ENV: 'test',
  NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-anon-key-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-service-role-key',
  GEMINI_API_KEY: 'contract-test-key-0000',
} as const;

const original = process.env;

beforeAll(() => {
  process.env = { ...ENV };
  resetEnvCache();
});

afterAll(() => {
  process.env = original;
  resetEnvCache();
});

/** What the Gemini client actually puts on the wire for this request. */
async function sent(request: ReturnType<typeof clipReadingRequest>) {
  let endpoint = '';
  let body: unknown;
  await completeStructured(request, {
    fetchImpl: (url, init) => {
      if (typeof init.body !== 'string') throw new Error('the client sends a JSON string');
      endpoint = url;
      body = JSON.parse(init.body);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            model: request.model,
            choices: [{ finish_reason: 'stop', message: { content: '{"movements":[]}' } }],
          }),
          { status: 200 },
        ),
      );
    },
  });
  return { endpoint, body };
}

const PRODUCT = {
  name: ' Total Care ',
  brand: 'Listerine',
  variant: '',
  size: '',
  package_type: 'bottle',
  visible_text: 'LISTERINE TOTAL CARE',
  identity_readable: true,
  quantity: 1,
};
const TAKE = { seconds: 2.25, direction: 'removed', product: PRODUCT };
// A movement Gemini named with an empty string (production, 2026-10-12).
const UNNAMED = {
  seconds: 3,
  direction: 'removed',
  product: { ...PRODUCT, name: '', identity_readable: false },
};

/**
 * Replies and what the route answers with each: the evaluation's replica of the
 * route must give these movements, keeping a reply whose broken movements still
 * say when and which way, and refusing the rest whole.
 */
function readings() {
  const replies = [
    JSON.stringify({ movements: [TAKE, { seconds: 5, direction: 'uncertain', product: null }] }),
    JSON.stringify({ movements: [TAKE, UNNAMED] }),
    JSON.stringify({ movements: [UNNAMED] }),
    JSON.stringify({ movements: [{ ...TAKE, product: { ...PRODUCT, quantity: 0 }, note: 'x' }] }),
  ].map((text) => ({ text, answer: parseClipReading(text) }));
  const refusals = [
    JSON.stringify({ movements: [TAKE, { ...UNNAMED, direction: 'sideways' }] }),
    JSON.stringify({ movements: [TAKE, { ...UNNAMED, seconds: -1 }] }),
    JSON.stringify({ movements: [TAKE, null] }),
    JSON.stringify({ movements: [TAKE], note: 'x' }),
  ];
  for (const text of refusals) {
    expect(() => parseClipReading(text)).toThrow(ClipReadingMalformedError);
  }
  return { replies, refusals };
}

async function buildContract() {
  const model = getEnv().CAMERA_RECOGNITION_MODEL;
  if (!model) throw new Error('the env schema did not resolve its default recognition model');
  const request = clipReadingRequest(model, FRAMES);
  const [prompt] = request.content;
  if (prompt?.type !== 'text') throw new Error('a clip reading must open with its prompt');
  const { endpoint, body } = await sent(request);
  return {
    contract: CLIP_RECOGNITION_CONTRACT,
    generated_from: 'apps/web/lib/vision/clip-recognition.ts (clipReadingRequest)',
    regenerate: 'npm --workspace @procuremate/web run contract:clip',
    endpoint,
    model,
    timeout_ms: request.timeoutMs,
    prompt: prompt.text,
    schema_name: request.schemaName,
    response_schema: request.schema,
    generation: request.generation,
    limits: { max_frames: MAX_CLIP_FRAMES, max_frame_b64_chars: MAX_CLIP_FRAME_B64_CHARS },
    // A worked example: these frames sent as this request, and the identities
    // the route stamps on its answer for this model and sampling.
    example: {
      frames: FRAMES,
      request: body,
      sampling: SAMPLING,
      model_id: clipModelId(model),
      policy_id: clipPolicyId(model, SAMPLING, true),
    },
    ...readings(),
  };
}

/** One eval-only variant as `--contract-variant` reads it: production's layout, its policy. */
async function buildVariant(variant: ClipPolicyVariant, order: number) {
  const model = getEnv().CAMERA_RECOGNITION_MODEL;
  if (!model) throw new Error('the env schema did not resolve its default recognition model');
  const request = clipReadingRequest(model, FRAMES, { policy: variant.policy, reach: REACH });
  const { endpoint, body } = await sent(request);
  return {
    contract: CLIP_RECOGNITION_CONTRACT,
    variant: { name: variant.name, order, change: variant.change },
    generated_from: 'apps/web/lib/vision/clip-recognition-variants.ts (CLIP_POLICY_VARIANTS)',
    regenerate: REGENERATE,
    endpoint,
    model,
    timeout_ms: request.timeoutMs,
    // The wording the policy id hashes: a variant that says the reach window keeps
    // its placeholders here, and the example's request shows them filled in.
    prompt: clipPrompt(true, variant.policy),
    schema_name: request.schemaName,
    response_schema: request.schema,
    generation: request.generation,
    limits: { max_frames: MAX_CLIP_FRAMES, max_frame_b64_chars: MAX_CLIP_FRAME_B64_CHARS },
    example: {
      frames: FRAMES,
      reach: REACH,
      request: body,
      sampling: SAMPLING,
      model_id: clipModelId(model),
      policy_id: clipPolicyId(model, SAMPLING, true, variant.policy),
    },
  };
}

describe('the clip-reading contract the camera evaluation reads', () => {
  it('matches the committed file', async () => {
    const contract = await buildContract();
    await expect(`${JSON.stringify(contract, null, 2)}\n`).toMatchFileSnapshot(CONTRACT);
  });
});

describe('the eval-only variants the camera evaluation can read instead', () => {
  it('match the committed files, which the index names with their hashes', async () => {
    const committed = [];
    for (const [at, variant] of CLIP_POLICY_VARIANTS.entries()) {
      const text = `${JSON.stringify(await buildVariant(variant, at + 1), null, 2)}\n`;
      await expect(text).toMatchFileSnapshot(`${VARIANTS}/${variant.name}.json`);
      committed.push({
        name: variant.name,
        fixture: `${variant.name}.json`,
        sha256: createHash('sha256').update(text).digest('hex'),
      });
    }
    const index = {
      generated_from: 'apps/web/lib/vision/clip-recognition-variants.ts (CLIP_POLICY_VARIANTS)',
      regenerate: REGENERATE,
      // Eval-only: production never sends one. The evaluator reads only these.
      variants: committed,
    };
    await expect(`${JSON.stringify(index, null, 2)}\n`).toMatchFileSnapshot(
      `${VARIANTS}/index.json`,
    );
  });

  it('leave nothing else in their folder', () => {
    // A deleted or promoted variant's file goes with it. A missing one fails above
    // (in CI); a regeneration writes its files only once this file has run.
    const committed = new Set([
      ...CLIP_POLICY_VARIANTS.map(({ name }) => `${name}.json`),
      'index.json',
    ]);
    const folder = join(__dirname, VARIANTS);
    const present = existsSync(folder) ? readdirSync(folder) : [];
    expect(present.filter((name) => !committed.has(name))).toEqual([]);
  });
});
