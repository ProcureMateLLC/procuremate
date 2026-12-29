import { describe, it, expect } from 'vitest';
import { chooseChatModel } from '../model-router';
import { PRIMARY_MODEL, ESCALATION_MODEL, FAST_MODEL } from '@/lib/claude/client';

describe('chooseChatModel', () => {
  it('keeps routine lookups on the primary model', () => {
    for (const msg of [
      'how many gloves do we have',
      "what's in Storage",
      'where are the bandages',
      'add 3 boxes of masks to the Pantry',
      'snooze the gloves rec for a week',
    ]) {
      const choice = chooseChatModel(msg);
      expect(choice.model).toBe(PRIMARY_MODEL);
      expect(choice.escalated).toBe(false);
    }
  });

  it('escalates analytical asks to the stronger model', () => {
    for (const msg of [
      'why is the buy board recommending a purchase instead of a move',
      'compare Costco versus Medline for gloves',
      'a comparison of our top two vendors',
      'analyze our spend across all rooms this quarter',
      'walk me through the trade-off between buying and moving',
      'break this down for me step-by-step',
      'optimize our reorder plan for next month',
      'which vendor is most reliable for bandages',
      'reconcile the invoice against what we received',
    ]) {
      const choice = chooseChatModel(msg);
      expect(choice.model).toBe(ESCALATION_MODEL);
      expect(choice.escalated).toBe(true);
    }
  });

  it('keeps a long-but-not-quite-threshold, keyword-free message on the primary', () => {
    // 319 chars, no trigger word — pins the >= 320 boundary against an off-by-one.
    const msg = 'a'.repeat(319);
    expect(msg.length).toBe(319);
    const choice = chooseChatModel(msg);
    expect(choice.model).toBe(PRIMARY_MODEL);
    expect(choice.escalated).toBe(false);
  });

  it('escalates very long, multi-constraint messages even without a keyword', () => {
    const long = `We just took delivery of several pallets and I need to sort out where everything goes. ${'Some go to the main storage and some to the clinic and some to the overflow area near the loading dock. '.repeat(3)}`;
    expect(long.length).toBeGreaterThanOrEqual(320);
    expect(chooseChatModel(long).escalated).toBe(true);
  });

  it('never escalates when disabled (the spend off-switch)', () => {
    const choice = chooseChatModel('why is this happening across all buildings', {
      enabled: false,
    });
    expect(choice.model).toBe(PRIMARY_MODEL);
    expect(choice.escalated).toBe(false);
  });

  it('is deterministic — same message routes the same way', () => {
    const msg = 'compare our two vendors';
    expect(chooseChatModel(msg)).toEqual(chooseChatModel(msg));
  });
});

describe('chooseChatModel — org model tier', () => {
  const ANALYTICAL = 'why is the buy board recommending a purchase instead of a move';
  const ROUTINE = 'how many gloves do we have';

  it('defaults to balanced when the org has no tier set', () => {
    // An org row written before the tier column existed must keep today's
    // behavior rather than silently changing which model answers.
    expect(chooseChatModel(ANALYTICAL).model).toBe(ESCALATION_MODEL);
    expect(chooseChatModel(ROUTINE).model).toBe(PRIMARY_MODEL);
  });

  it('pins the fast tier to the cheap model even on an analytical ask', () => {
    // The point of this tier is a predictable floor on spend; escalating would
    // defeat it and surprise an org that chose it to conserve credit.
    const choice = chooseChatModel(ANALYTICAL, { tier: 'fast' });
    expect(choice.model).toBe(FAST_MODEL);
    expect(choice.escalated).toBe(false);
  });

  it('pins the capable tier to the strongest model even on a routine ask', () => {
    const choice = chooseChatModel(ROUTINE, { tier: 'capable' });
    expect(choice.model).toBe(ESCALATION_MODEL);
    expect(choice.escalated).toBe(false);
  });

  it('keeps per-message escalation only on the balanced tier', () => {
    expect(chooseChatModel(ANALYTICAL, { tier: 'balanced' }).escalated).toBe(true);
    expect(chooseChatModel(ROUTINE, { tier: 'balanced' }).escalated).toBe(false);
  });

  it('lets the operational off-switch override escalation on balanced', () => {
    const choice = chooseChatModel(ANALYTICAL, { tier: 'balanced', enabled: false });
    expect(choice.model).toBe(PRIMARY_MODEL);
    expect(choice.escalated).toBe(false);
  });

  it('ignores the off-switch on tiers that never escalate', () => {
    expect(chooseChatModel(ANALYTICAL, { tier: 'capable', enabled: false }).model).toBe(
      ESCALATION_MODEL,
    );
    expect(chooseChatModel(ANALYTICAL, { tier: 'fast', enabled: false }).model).toBe(FAST_MODEL);
  });
});
