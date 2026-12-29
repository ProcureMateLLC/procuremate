import { describe, it, expect, vi, afterEach } from 'vitest';

/**
 * The tier -> model mapping the chat route (and its OpenAI fallback) consumes.
 * The `openai` field used to be dead config — never read — so the fallback ran
 * one hardcoded model for every tier. These tests pin that each tier maps to a
 * distinct OpenAI fallback and that the documented OPENAI_* overrides are honored,
 * so the field can't silently drift back to dead/uniform.
 */
vi.mock('@/lib/claude/client', () => ({
  PRIMARY_MODEL: 'anthropic-primary',
  ESCALATION_MODEL: 'anthropic-escalation',
  FAST_MODEL: 'anthropic-fast',
}));

import { modelsForTier } from '../tier-models';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('modelsForTier', () => {
  it('fast: pins one cheap model, no escalation, with an OpenAI fallback', () => {
    const m = modelsForTier('fast');
    expect(m.escalates).toBe(false);
    expect(m.anthropicPrimary).toBe('anthropic-fast');
    expect(m.anthropicEscalation).toBe('anthropic-fast');
    expect(m.openai).toBeTruthy();
  });

  it('balanced: two anthropic models and may escalate', () => {
    const m = modelsForTier('balanced');
    expect(m.escalates).toBe(true);
    expect(m.anthropicPrimary).toBe('anthropic-primary');
    expect(m.anthropicEscalation).toBe('anthropic-escalation');
    expect(m.openai).toBeTruthy();
  });

  it('capable: pins the strongest model, no escalation', () => {
    const m = modelsForTier('capable');
    expect(m.escalates).toBe(false);
    expect(m.anthropicPrimary).toBe('anthropic-escalation');
    expect(m.anthropicEscalation).toBe('anthropic-escalation');
    expect(m.openai).toBeTruthy();
  });

  it('maps each tier to a DISTINCT OpenAI fallback model', () => {
    const openai = (['fast', 'balanced', 'capable'] as const).map((t) => modelsForTier(t).openai);
    expect(new Set(openai).size).toBe(3);
  });

  it('honors the per-tier OPENAI_* env overrides', async () => {
    vi.stubEnv('OPENAI_FAST_MODEL', 'fast-x');
    vi.stubEnv('OPENAI_MODEL', 'balanced-x');
    vi.stubEnv('OPENAI_CAPABLE_MODEL', 'capable-x');
    vi.resetModules();
    const { modelsForTier: fresh } = await import('../tier-models');
    expect(fresh('fast').openai).toBe('fast-x');
    expect(fresh('balanced').openai).toBe('balanced-x');
    expect(fresh('capable').openai).toBe('capable-x');
  });
});
