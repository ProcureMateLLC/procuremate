import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getEnv, resetEnvCache } from '../env';
import { CAMERA_LABEL_TEXT_RETENTION_DEFAULT_DAYS } from '../camera/label-text-retention';

/**
 * PM-338: a stubbed-out optional feature key (e.g. TAVILY_API_KEY=stub in
 * Vercel) must be treated exactly like no key — the feature reports "not
 * configured" — instead of failing boot validation and taking the site down.
 * Secrets that authenticate inbound requests stay strict.
 */

const REQUIRED_PROD_ENV = {
  NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-anon-key-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-service-role-key',
  NEXT_PUBLIC_APP_URL: 'https://app.example.com',
  ROOM_QR_GRANT_SECRET: 'room-qr-grant-secret-value',
  CAMERA_AGENT_MIN_VERSION: '0.1.2',
};

describe('getEnv — placeholder feature keys (PM-338)', () => {
  const orig = process.env;

  beforeEach(() => {
    process.env = { ...orig, ...REQUIRED_PROD_ENV, NODE_ENV: 'production' };
    resetEnvCache();
  });

  afterEach(() => {
    process.env = orig;
    resetEnvCache();
  });

  it('boots in production with a placeholder TAVILY_API_KEY, treating it as unset', () => {
    process.env.TAVILY_API_KEY = 'stub';
    const env = getEnv();
    expect(env.TAVILY_API_KEY).toBeUndefined();
  });

  it('boots in production with a placeholder ANTHROPIC_API_KEY, treating it as unset', () => {
    process.env.ANTHROPIC_API_KEY = 'TODO';
    const env = getEnv();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('passes a plausible key through untouched', () => {
    process.env.TAVILY_API_KEY = 'tvly-dev-xxxxxxxxxxxxxxxxxxxxxxxx';
    const env = getEnv();
    expect(env.TAVILY_API_KEY).toBe('tvly-dev-xxxxxxxxxxxxxxxxxxxxxxxx');
  });

  it('still treats an empty-string key as unset', () => {
    process.env.TAVILY_API_KEY = '';
    const env = getEnv();
    expect(env.TAVILY_API_KEY).toBeUndefined();
  });

  it('keeps inbound-auth secrets strict: a placeholder CRON_SECRET still fails prod boot', () => {
    process.env.CRON_SECRET = 'stub';
    expect(() => getEnv()).toThrow(/CRON_SECRET/);
  });

  it('treats a placeholder as unset in development too (checks agree everywhere)', () => {
    process.env = { ...orig, ...REQUIRED_PROD_ENV, NODE_ENV: 'development' };
    resetEnvCache();
    process.env.TAVILY_API_KEY = 'stub';
    const env = getEnv();
    expect(env.TAVILY_API_KEY).toBeUndefined();
  });

  it('keeps camera pairing disabled by default', () => {
    delete process.env.CAMERA_AGENT_PAIRING_ENABLED;
    resetEnvCache();

    expect(getEnv().CAMERA_AGENT_PAIRING_ENABLED).toBe('false');
  });

  // Whether camera analysis is on now follows the Gemini configuration alone
  // (`cloudRecognitionReady`). The retired display switch may still sit in a
  // deployment's variables; whatever it holds must neither stop production
  // booting nor reach any code, because the schema strips unknown keys.
  it.each(['true', 'false', 'not-a-boolean'])(
    'boots in production with the retired analysis switch still set to %s, and drops it',
    (value) => {
      process.env.CAMERA_AGENT_INFERENCE_ENABLED = value;
      resetEnvCache();

      const env = getEnv();

      expect(Object.keys(env)).not.toContain('CAMERA_AGENT_INFERENCE_ENABLED');
    },
  );

  it('defaults reviewed camera label text retention to the 90 days the privacy page states', () => {
    delete process.env.CAMERA_LABEL_TEXT_RETENTION_DAYS;
    expect(CAMERA_LABEL_TEXT_RETENTION_DEFAULT_DAYS).toBe(90);
    expect(getEnv().CAMERA_LABEL_TEXT_RETENTION_DAYS).toBe(
      CAMERA_LABEL_TEXT_RETENTION_DEFAULT_DAYS,
    );
  });
  it.each(['6', '3651', '7.5'])(
    'rejects camera label retention outside safe bounds: %s',
    (value) => {
      process.env.CAMERA_LABEL_TEXT_RETENTION_DAYS = value;
      expect(() => getEnv()).toThrow(/CAMERA_LABEL_TEXT_RETENTION_DAYS/);
    },
  );
  it.each(['7', '3650'])('accepts camera label retention boundary %s', (value) => {
    process.env.CAMERA_LABEL_TEXT_RETENTION_DAYS = value;
    expect(getEnv().CAMERA_LABEL_TEXT_RETENTION_DAYS).toBe(Number(value));
  });

  it('defaults user-submitted still-image retention to the public 30-day policy', () => {
    delete process.env.IMAGE_RETENTION_DAYS;
    resetEnvCache();

    expect(getEnv().IMAGE_RETENTION_DAYS).toBe(30);
  });

  it('keeps phone setup unavailable until a general or organization rollout is configured', () => {
    delete process.env.CAMERA_PHONE_SETUP_ENABLED;
    delete process.env.CAMERA_PHONE_SETUP_ORGANIZATION_IDS;
    expect(getEnv().CAMERA_PHONE_SETUP_ENABLED).toBe('false');
    expect(getEnv().CAMERA_PHONE_SETUP_ORGANIZATION_IDS).toBeUndefined();
  });

  it.each(['*', 'not-an-organization', 'a5460001-0000-4000-8000-000000000001,'])(
    'refuses malformed phone setup organization selection %s',
    (value) => {
      process.env.CAMERA_PHONE_SETUP_ORGANIZATION_IDS = value;
      expect(() => getEnv()).toThrow(/CAMERA_PHONE_SETUP_ORGANIZATION_IDS/);
    },
  );

  it('accepts an explicit list of phone setup organizations', () => {
    const value = ' A5460001-0000-4000-8000-000000000001, a5460001-0000-4000-8000-000000000002 ';
    process.env.CAMERA_PHONE_SETUP_ORGANIZATION_IDS = value;
    expect(getEnv().CAMERA_PHONE_SETUP_ORGANIZATION_IDS).toBe(value);
  });

  it('leaves the facility allowlist unset until organizations are approved', () => {
    delete process.env.CAMERA_CLIP_EGRESS_ORGANIZATION_IDS;
    expect(getEnv().CAMERA_CLIP_EGRESS_ORGANIZATION_IDS).toBeUndefined();
  });

  it.each(['*', 'not-an-organization', 'a5460001-0000-4000-8000-000000000001,not-a-uuid'])(
    'refuses malformed clip egress organization selection %s',
    (value) => {
      process.env.CAMERA_CLIP_EGRESS_ORGANIZATION_IDS = value;
      expect(() => getEnv()).toThrow(/CAMERA_CLIP_EGRESS_ORGANIZATION_IDS/);
    },
  );

  it.each([
    ' A5460001-0000-4000-8000-000000000001, a5460001-0000-4000-8000-000000000002 ',
    'a5460001-0000-4000-8000-000000000001,',
    ', a5460001-0000-4000-8000-000000000001, ,',
    ' , , ',
  ])('accepts harmless empty clip egress list entries in %s', (value) => {
    process.env.CAMERA_CLIP_EGRESS_ORGANIZATION_IDS = value;
    expect(getEnv().CAMERA_CLIP_EGRESS_ORGANIZATION_IDS).toBe(value);
  });

  it('requires an explicit minimum camera-helper version in production', () => {
    delete process.env.CAMERA_AGENT_MIN_VERSION;
    resetEnvCache();

    expect(() => getEnv()).toThrow(/CAMERA_AGENT_MIN_VERSION/);
  });

  it('rejects a malformed minimum camera-helper version', () => {
    process.env.CAMERA_AGENT_MIN_VERSION = 'latest';
    resetEnvCache();

    expect(() => getEnv()).toThrow(/CAMERA_AGENT_MIN_VERSION/);
  });
});

describe('getEnv — Gemini camera recognition', () => {
  const orig = process.env;

  beforeEach(() => {
    process.env = { ...orig, ...REQUIRED_PROD_ENV, NODE_ENV: 'production' };
    resetEnvCache();
  });

  afterEach(() => {
    process.env = orig;
    resetEnvCache();
  });

  it('names the Gemini model without assuming access is configured', () => {
    delete process.env.CAMERA_RECOGNITION_MODEL;
    delete process.env.GEMINI_API_KEY;
    resetEnvCache();
    const env = getEnv();
    expect(env.CAMERA_RECOGNITION_MODEL).toBe('gemini-3.8-flash');
    expect(env.GEMINI_API_KEY).toBeUndefined();
  });

  it.each([
    ['CAMERA_RECOGNITION_MODE', 'retired-setting'],
    ['VISION_SEMANTIC_MODEL_ID', 'retired-setting'],
    ['VISION_SEMANTIC_MODEL_ARTIFACT_KEY', 'retired-setting'],
    ['VISION_SEMANTIC_PROJECTOR_ID', 'retired-setting'],
    ['VISION_SEMANTIC_PROJECTOR_ARTIFACT_KEY', 'retired-setting'],
    ['VISION_POSE_MODEL_ID', 'retired-setting'],
    ['VISION_POSE_MODEL_ARTIFACT_KEY', 'retired-setting'],
    ['VISION_EMBEDDING_MODEL_ID', 'retired-setting'],
    ['VISION_EMBEDDING_MODEL_ARTIFACT_KEY', '../bad'],
    ['VISION_EMBEDDING_CALIBRATION_MODEL_ID', 'retired-setting'],
    ['VISION_EMBEDDING_MATCH_MIN_SCORE', '1.5'],
    ['VISION_EMBEDDING_MATCH_MIN_MARGIN', 'retired-setting'],
    ['ROBOFLOW_API_KEY', 'retired-setting'],
    ['ROBOFLOW_API_URL', 'retired-setting'],
    ['ROBOFLOW_WORKFLOW_B_ID', 'retired-setting'],
    ['ROBOFLOW_WORKSPACE', 'retired-setting'],
  ])('ignores the retired %s setting left on a deployment', (key, value) => {
    process.env[key] = value;
    resetEnvCache();

    expect(getEnv()).not.toHaveProperty(key);
  });

  it('treats a placeholder Gemini key as unset, like the other feature keys', () => {
    process.env.GEMINI_API_KEY = 'stub';
    resetEnvCache();
    expect(getEnv().GEMINI_API_KEY).toBeUndefined();
  });
});
