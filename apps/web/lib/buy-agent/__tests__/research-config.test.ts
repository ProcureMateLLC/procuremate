import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { missingResearchEnv } from '../research-config';
import { resetEnvCache } from '@/lib/env';

// Required vars so getEnv()'s schema parse succeeds and the validated env (not
// the raw-process.env dev fallback) is what missingResearchEnv reads.
const PARSEABLE_ENV = {
  NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-anon-key-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-service-role-key',
};

describe('missingResearchEnv', () => {
  const orig = process.env;

  beforeEach(() => {
    process.env = { ...orig, ...PARSEABLE_ENV };
    resetEnvCache();
  });

  afterEach(() => {
    process.env = orig;
    resetEnvCache();
  });

  it('reports ANTHROPIC_API_KEY first when it is missing', () => {
    delete process.env.ANTHROPIC_API_KEY;
    process.env.TAVILY_API_KEY = 'tvly-xxxxxxxxxx';
    expect(missingResearchEnv()).toBe('ANTHROPIC_API_KEY');
  });

  it('reports TAVILY_API_KEY when only the web-search key is missing', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-xxxxxxxxxx';
    delete process.env.TAVILY_API_KEY;
    expect(missingResearchEnv()).toBe('TAVILY_API_KEY');
  });

  it('reports a placeholder TAVILY_API_KEY as missing — same as no key (PM-338)', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-xxxxxxxxxx';
    process.env.TAVILY_API_KEY = 'stub';
    expect(missingResearchEnv()).toBe('TAVILY_API_KEY');
  });

  it('reports a placeholder ANTHROPIC_API_KEY as missing — same as no key (PM-338)', () => {
    process.env.ANTHROPIC_API_KEY = 'TODO';
    process.env.TAVILY_API_KEY = 'tvly-xxxxxxxxxx';
    expect(missingResearchEnv()).toBe('ANTHROPIC_API_KEY');
  });

  it('returns null when both research keys are configured', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-xxxxxxxxxx';
    process.env.TAVILY_API_KEY = 'tvly-xxxxxxxxxx';
    expect(missingResearchEnv()).toBeNull();
  });
});
