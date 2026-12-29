import { describe, expect, it } from 'vitest';
import {
  CLIP_READING_JSON_SCHEMA,
  CLIP_RECOGNITION_CONTRACT,
  ClipReadingMalformedError,
  PRODUCTION_CLIP_POLICY,
  buildClipContent,
  clipModelId,
  clipPolicyId,
  clipReadingRequest,
  cloudRecognitionReady,
  clipPrompt,
  clipRecognizeRequestSchema,
  parseClipReading,
  type ClipPolicy,
} from '../clip-recognition';

const FRAME = 'A'.repeat(64);
const SAMPLING = { every_s: 0.25, max_edge: 768, jpeg_quality: 80 };

function request(overrides: Record<string, unknown> = {}) {
  return {
    camera_id: '11111111-1111-4111-a111-111111111111',
    room_id: '22222222-2222-4222-a222-222222222222',
    config_revision: 'monitoring-v1:x',
    agent_request_id: 'request-12345',
    captured_at: '2026-09-26T12:00:00Z',
    area: { x: 0.2, y: 0.2, width: 0.6, height: 0.6 },
    sampling: SAMPLING,
    reach: { entry_s: 2.0, exit_s: 4.0 },
    frames: [
      { t: 0, jpeg_b64: FRAME },
      { t: 0.25, jpeg_b64: FRAME },
    ],
    ...overrides,
  };
}

describe('clipRecognizeRequestSchema (what the helper sends)', () => {
  it('accepts a well-formed clip', () => {
    expect(clipRecognizeRequestSchema.safeParse(request()).success).toBe(true);
  });

  it.each([
    ['one frame', { frames: [{ t: 0, jpeg_b64: FRAME }] }],
    [
      'frames out of order',
      {
        frames: [
          { t: 1, jpeg_b64: FRAME },
          { t: 0.5, jpeg_b64: FRAME },
        ],
      },
    ],
    [
      'a frame that is not base64',
      {
        frames: [
          { t: 0, jpeg_b64: FRAME },
          { t: 1, jpeg_b64: 'not base64!!' },
        ],
      },
    ],
    ['an unknown field', { extra: true }],
    ['an area outside the frame', { area: { x: 1.5, y: 0, width: 0.1, height: 0.1 } }],
  ])('refuses %s', (_label, overrides) => {
    expect(clipRecognizeRequestSchema.safeParse(request(overrides)).success).toBe(false);
  });
});

describe('parseClipReading (what the model answers)', () => {
  const product = {
    name: 'Rubbing Alcohol',
    brand: 'Leader',
    variant: '91%',
    size: '',
    package_type: 'bottle',
    visible_text: 'LEADER Rubbing Alcohol 91%',
    identity_readable: true,
    quantity: 2,
  };

  it('parses a strict reading', () => {
    const reading = parseClipReading(
      JSON.stringify({ movements: [{ seconds: 2.2, direction: 'removed', product }] }),
    );
    expect(reading.movements[0]?.product?.quantity).toBe(2);
    expect(parseClipReading('{"movements":[]}').movements).toEqual([]);
  });

  it.each([
    ['not JSON', 'nope'],
    [
      'an unknown direction',
      JSON.stringify({ movements: [{ seconds: 1, direction: 'moved', product: null }] }),
    ],
    ['an extra key', JSON.stringify({ movements: [], note: 'hi' })],
    ['movements that are not a list', JSON.stringify({ movements: { seconds: 1 } })],
    [
      'more than fifty movements',
      JSON.stringify({
        movements: Array.from({ length: 51 }, () => ({
          seconds: 1,
          direction: 'added',
          product: null,
        })),
      }),
    ],
  ])('refuses %s', (_label, text) => {
    expect(() => parseClipReading(text)).toThrow(ClipReadingMalformedError);
  });

  function malformedDetails(text: string) {
    try {
      parseClipReading(text);
    } catch (error) {
      if (error instanceof ClipReadingMalformedError) return error.details;
      throw error;
    }
    throw new Error('the reading parsed');
  }

  it('counts the movements of a broken reading and names which ones broke', () => {
    const text = JSON.stringify({
      movements: [
        { seconds: 1, direction: 'removed', product },
        { seconds: 2, direction: 'sideways', product: null },
        { seconds: 3, direction: 'added', product: { ...product, quantity: 0, extra: 'x' } },
      ],
    });
    expect(malformedDetails(text)).toEqual({ movement_count: 3, invalid_movement_indices: [1, 2] });
  });

  it.each([
    ['not JSON', 'nope', { movement_count: null, invalid_movement_indices: [] }],
    [
      'no movements list',
      '{"movements":"none"}',
      { movement_count: null, invalid_movement_indices: [] },
    ],
    [
      'an extra key beside good movements',
      JSON.stringify({ movements: [{ seconds: 1, direction: 'added', product }], note: 'hi' }),
      { movement_count: 1, invalid_movement_indices: [] },
    ],
  ])('reports only counts and positions for %s', (_label, text, details) => {
    expect(malformedDetails(text)).toEqual(details);
  });

  describe('a reply that broke the contract in some movements only', () => {
    const unreadable = { ...product, name: '', identity_readable: false };

    it('keeps the valid take and asks about the movement with an empty name (2026-10-12 21:46)', () => {
      const reading = parseClipReading(
        JSON.stringify({
          movements: [
            { seconds: 2.2, direction: 'removed', product },
            { seconds: 4.1, direction: 'removed', product: unreadable },
          ],
        }),
      );
      expect(reading.movements).toEqual([
        { seconds: 2.2, direction: 'removed', product },
        // The same moment and direction, nothing about the product: the Helper
        // reads a null product as unreadable and asks a person to name it.
        { seconds: 4.1, direction: 'removed', product: null },
      ]);
      expect(reading.salvaged).toEqual([
        { index: 1, reason: 'movements.1.product.name (too_small)' },
      ]);
    });

    it('asks about a lone movement with an empty name instead of refusing the reading (00:55)', () => {
      const reading = parseClipReading(
        JSON.stringify({ movements: [{ seconds: 3, direction: 'added', product: unreadable }] }),
      );
      expect(reading.movements).toEqual([{ seconds: 3, direction: 'added', product: null }]);
      expect(reading.salvaged.map(({ index }) => index)).toEqual([0]);
    });

    it('keeps a valid reply exactly as it was, with nothing salvaged', () => {
      const text = JSON.stringify({
        movements: [
          { seconds: 1, direction: 'added', product },
          { seconds: 5, direction: 'uncertain', product: null },
        ],
      });
      expect(parseClipReading(text)).toEqual({ ...JSON.parse(text), salvaged: [] });
    });

    it.each([
      ['a zero quantity', { ...product, quantity: 0 }, 'product.quantity (too_small)'],
      ['an unread name', { ...product, name: '   ' }, 'product.name (too_small)'],
      ['a key the contract lacks', { ...product, note: 'x' }, 'product (unrecognized_keys)'],
      ['an unknown package', { ...product, package_type: 'tube' }, 'product.package_type'],
      ['a product that is not an object', 'Rubbing Alcohol', 'product (invalid_type)'],
    ])('keeps only the moment of a movement broken by %s', (_label, broken, reason) => {
      const reading = parseClipReading(
        JSON.stringify({
          movements: [
            { seconds: 0.5, direction: 'uncertain', product: null },
            { seconds: 1.5, direction: 'removed', product: broken },
            { seconds: 2.5, direction: 'added', product },
          ],
        }),
      );
      expect(reading.movements).toEqual([
        { seconds: 0.5, direction: 'uncertain', product: null },
        { seconds: 1.5, direction: 'removed', product: null },
        { seconds: 2.5, direction: 'added', product },
      ]);
      expect(reading.salvaged).toHaveLength(1);
      expect(reading.salvaged[0]?.index).toBe(1);
      expect(reading.salvaged[0]?.reason).toContain(`movements.1.${reason}`);
    });

    it('asks about each broken movement once, in reply order', () => {
      const reading = parseClipReading(
        JSON.stringify({
          movements: [
            { seconds: 1, direction: 'removed', product: unreadable, note: 'x' },
            { seconds: 2, direction: 'removed', product },
            { seconds: 3, direction: 'added', product: { ...product, quantity: -1 } },
          ],
        }),
      );
      expect(reading.movements.map((movement) => movement.product?.name ?? null)).toEqual([
        null,
        product.name,
        null,
      ]);
      expect(reading.salvaged.map(({ index }) => index)).toEqual([0, 2]);
    });

    it('carries none of the broken movement’s words, in the reading or in why it broke', () => {
      const words = 'PRIVATE LABEL WORDS';
      const reading = parseClipReading(
        JSON.stringify({
          movements: [
            {
              seconds: 1,
              direction: 'removed',
              product: { ...unreadable, brand: words, visible_text: words, [words]: words },
            },
          ],
        }),
      );
      expect(JSON.stringify(reading)).not.toContain(words);
    });

    it.each([
      ['a direction the contract lacks', { seconds: 2, direction: 'sideways', product }],
      ['no direction', { seconds: 2, product: null }],
      ['no time', { direction: 'removed', product: unreadable }],
      ['a negative time', { seconds: -1, direction: 'removed', product: unreadable }],
      ['a time that is text', { seconds: '2', direction: 'removed', product: unreadable }],
      ['a movement that is not an object', 'removed a bottle'],
      ['a null movement', null],
    ])(
      'refuses the whole reading when a broken movement has %s: it cannot be asked about',
      (_label, broken) => {
        const text = JSON.stringify({
          movements: [{ seconds: 1, direction: 'removed', product }, broken],
        });
        expect(malformedDetails(text)).toEqual({
          movement_count: 2,
          invalid_movement_indices: [1],
        });
      },
    );
  });
});

describe('the structured-output schema', () => {
  it('has every property required and no extras, and never uses maxItems', () => {
    const json = JSON.stringify(CLIP_READING_JSON_SCHEMA);
    expect(json).not.toContain('maxItems');
    expect(json).not.toContain('pattern');
    const movement = CLIP_READING_JSON_SCHEMA.properties.movements.items;
    expect(movement.required).toEqual(['seconds', 'direction', 'product']);
    expect(movement.additionalProperties).toBe(false);
  });
});

describe('buildClipContent', () => {
  it('leads with the prompt and times every frame', () => {
    const content = buildClipContent(
      [
        { t: 0, jpeg_b64: FRAME },
        { t: 0.25, jpeg_b64: FRAME },
      ],
      { hasArea: true },
    );
    expect(content[0]).toEqual({ type: 'text', text: clipPrompt(true) });
    expect(clipPrompt(true)).toContain('outlined in green');
    expect(clipPrompt(false)).not.toContain('outlined in green');
    expect(content[1]).toEqual({ type: 'text', text: 't=0.0s' });
    expect(content[2]).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/jpeg;base64,${FRAME}` },
    });
    expect(content).toHaveLength(5);
  });
});

describe('identities', () => {
  it('are content-addressed digests the database gate accepts', () => {
    expect(clipModelId('gemini-3.8-flash')).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(clipModelId('gemini-3.8-flash')).toBe(clipModelId(' gemini-3.8-flash '));
    expect(clipModelId('gemini-3.8-flash')).not.toBe(clipModelId('gemini-3.8-pro'));
    const policy = clipPolicyId('gemini-3.8-flash', SAMPLING, true);
    expect(policy).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(policy).toBe(clipPolicyId('gemini-3.8-flash', { ...SAMPLING }, true));
    expect(policy).not.toBe(clipPolicyId('gemini-3.8-flash', { ...SAMPLING, every_s: 1 }, true));
    expect(policy).not.toBe(clipPolicyId('gemini-3.8-flash', SAMPLING, false));
    expect(policy).not.toBe(clipPolicyId('gemini-3.8-pro', SAMPLING, true));
  });
});

describe('PRODUCTION_CLIP_POLICY', () => {
  // The R1/R2 receipts used a schema with no quantity bounds. Tightening that
  // schema requires a new evaluation; those receipts must not validate this policy.
  const MEASURED_POLICY_ID =
    'sha256:5c51d58aad65017050521b9d1b6041d11278fb5262c8a1861f0c8aa70ef64805';
  const frames = [
    { t: 0, jpeg_b64: FRAME },
    { t: 0.25, jpeg_b64: FRAME },
  ];

  it('invalidates evaluation receipts from the unconstrained quantity schema', () => {
    expect(clipPolicyId('gemini-3.8-flash', SAMPLING, true)).not.toBe(MEASURED_POLICY_ID);
    expect(clipPolicyId('gemini-3.8-flash', SAMPLING, true, PRODUCTION_CLIP_POLICY)).not.toBe(
      MEASURED_POLICY_ID,
    );
  });

  it('is a new policy now that a broken movement is asked about, not the whole reading refused', () => {
    // clip-reading-v3 answered 422 for a reply with one broken movement, losing
    // its valid takes. Keeping them is another reading contract: v3 receipts and
    // saved replies must not validate it.
    const V3_POLICY_ID = 'sha256:3e2611d814fdf189a3080c3b5002a8629b57bdfe22960e6f8058e66c39e9fb72';
    expect(CLIP_RECOGNITION_CONTRACT).toBe('clip-reading-v4');
    expect(clipPolicyId('gemini-3.8-flash', SAMPLING, true)).not.toBe(V3_POLICY_ID);
  });

  it('is what every builder uses when it is given no policy', () => {
    expect(clipPrompt(true)).toBe(clipPrompt(true, PRODUCTION_CLIP_POLICY));
    expect(clipReadingRequest('gemini-3.8-flash', frames)).toEqual(
      clipReadingRequest('gemini-3.8-flash', frames, { policy: PRODUCTION_CLIP_POLICY }),
    );
  });

  it('needs nothing the recognize route does not hand it', () => {
    // The route builds every request from the model and the frames alone. Promoting a
    // policy that says the reach window means handing both builders there body.reach:
    // clipReadingRequest and catalogClipReadingRequest each take it.
    expect(PRODUCTION_CLIP_POLICY.prompt).not.toContain('{reach_');
    expect(() => clipReadingRequest('gemini-3.8-flash', frames)).not.toThrow();
  });
});

describe('a policy that says the reach window', () => {
  const policy: ClipPolicy = {
    ...PRODUCTION_CLIP_POLICY,
    prompt: `${PRODUCTION_CLIP_POLICY.prompt}\nA hand reached in from {reach_entry} to {reach_exit}.`,
  };
  const frames = [
    { t: 0, jpeg_b64: FRAME },
    { t: 1.25, jpeg_b64: FRAME },
  ];

  it('says it in the frames’ own clock, rounded as their times are', () => {
    const [prompt] = clipReadingRequest('gemini-3.8-flash', frames, {
      policy,
      reach: { entry_s: 0.25, exit_s: 1.25 },
    }).content;
    expect(prompt).toEqual({
      type: 'text',
      text: `${clipPrompt(true)}\nA hand reached in from t=0.3s to t=1.3s.`,
    });
  });

  it('is refused without one rather than sent with its placeholders', () => {
    expect(() => clipReadingRequest('gemini-3.8-flash', frames, { policy })).toThrow(
      /reach window/,
    );
  });

  it('is identified by its wording, never by one clip’s window', () => {
    expect(clipPrompt(true, policy)).toContain('from {reach_entry} to {reach_exit}.');
    expect(clipPolicyId('gemini-3.8-flash', SAMPLING, true, policy)).not.toBe(
      clipPolicyId('gemini-3.8-flash', SAMPLING, true),
    );
  });

  it('leaves a policy that does not say it untouched', () => {
    expect(
      clipReadingRequest('gemini-3.8-flash', frames, { reach: { entry_s: 0.25, exit_s: 1.25 } }),
    ).toEqual(clipReadingRequest('gemini-3.8-flash', frames));
  });
});

describe('cloudRecognitionReady', () => {
  const on = {
    GEMINI_API_KEY: 'AQ.test-key-1234567890',
    GEMINI_PRICE_INPUT_MICROS_PER_MTOK: 300_000,
    GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: 2_500_000,
  };

  it('is ready with a key and two positive prices', () => {
    expect(cloudRecognitionReady(on)).toBe(true);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'stays unavailable when either price is %s',
    (price) => {
      expect(cloudRecognitionReady({ ...on, GEMINI_PRICE_INPUT_MICROS_PER_MTOK: price })).toBe(
        false,
      );
      expect(cloudRecognitionReady({ ...on, GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: price })).toBe(
        false,
      );
      expect(
        cloudRecognitionReady({
          ...on,
          GEMINI_PRICE_INPUT_MICROS_PER_MTOK: price,
          GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: price,
        }),
      ).toBe(false);
    },
  );

  it.each(['GEMINI_PRICE_INPUT_MICROS_PER_MTOK', 'GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK'])(
    'stays unavailable without %s, so no read goes unpriced',
    (key) => {
      expect(cloudRecognitionReady({ ...on, [key]: undefined })).toBe(false);
    },
  );

  it('stays unavailable without a key', () => {
    expect(cloudRecognitionReady({ ...on, GEMINI_API_KEY: undefined })).toBe(false);
    expect(cloudRecognitionReady({ ...on, GEMINI_API_KEY: '' })).toBe(false);
  });
});

describe('clipReadingRequest', () => {
  it('uses the supported Gemini 3.8 reasoning setting without sampling parameters', () => {
    const reading = clipReadingRequest('gemini-3.8-flash', [{ t: 0, jpeg_b64: FRAME }]);

    expect(reading.generation).toEqual({ max_tokens: 8192, reasoning_effort: 'low' });
  });
});
