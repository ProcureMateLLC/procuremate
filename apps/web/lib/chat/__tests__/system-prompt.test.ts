import { describe, it, expect } from 'vitest';
import { buildChatSystemPrompt } from '../system-prompt';
import { TOOLS } from '../tools';

describe('buildChatSystemPrompt', () => {
  it('introduces the assistant as Argus, never Argus (PM-271)', () => {
    const prompt = buildChatSystemPrompt({
      orgName: 'Acme Clinic',
      vertical: 'medical_clinic',
      role: 'staff',
      capabilities: [],
    });
    expect(prompt).toContain('You are Argus');
    expect(prompt).toMatch(/refer to yourself.*Argus/i);
    // The old identity must be gone — but "ProcureMate" (the product) is fine.
    expect(prompt.replace(/ProcureMate/g, '')).not.toMatch(/\bMate\b/);
  });

  it('includes org name, vertical, role, capabilities, hard inventory rule, and tool grounding rule', () => {
    const prompt = buildChatSystemPrompt({
      orgName: 'Acme Clinic',
      vertical: 'medical_clinic',
      role: 'staff',
      capabilities: ['inventory.create', 'recommendation.act'],
    });
    expect(prompt).toContain('Acme Clinic');
    expect(prompt).toContain('medical');
    expect(prompt).toContain('staff');
    expect(prompt).toContain('inventory.create');
    expect(prompt).toContain('recommendation.act');
    // Stats are intentionally NOT in the prompt — they caused hallucination
    // (Claude would answer "we don't have X" from the SKU count without
    // calling search-inventory). See the column-name bug + the
    // "Hard rule on inventory questions" section.
    expect(prompt).toContain('<hard_rules>');
    expect(prompt).toMatch(/search-inventory/);
    expect(prompt).toMatch(/list-active-recs/);
    expect(prompt).toMatch(/never fabricate UUIDs/i);
  });

  it('injects the vertical category list + unit/whole-number guidance for add-inventory', () => {
    const prompt = buildChatSystemPrompt({
      orgName: 'Acme Pharmacy',
      vertical: 'pharmacy',
      role: 'owner',
      capabilities: ['inventory.create'],
    });
    // pharmacy's inventoryCategories: ['Rx', 'OTC', 'Supplies', 'Packaging']
    expect(prompt).toContain('Rx');
    expect(prompt).toContain('OTC');
    // Unit preservation (#3) + whole-number quantity (#4) + category pick (#6).
    expect(prompt).toMatch(/singular/i);
    expect(prompt).toMatch(/whole number/i);
    expect(prompt).toMatch(/best-fit/i);
  });

  it('uses each vertical own categories (food_bank differs from pharmacy)', () => {
    const foodBank = buildChatSystemPrompt({
      orgName: 'X',
      vertical: 'food_bank',
      role: 'owner',
      capabilities: [],
    });
    // food_bank: ['Dry Goods', 'Refrigerated', 'Frozen', 'Hygiene', 'Baby Supplies']
    expect(foodBank).toContain('Baby Supplies');
    expect(foodBank).not.toContain('Rx,');
  });

  it('warns Claude to refuse actions outside the capability set', () => {
    const prompt = buildChatSystemPrompt({
      orgName: 'X',
      vertical: 'restaurant',
      role: 'staff',
      capabilities: ['inventory.create'],
    });
    expect(prompt).toMatch(/refuse/i);
  });

  it('shows (none) when capabilities list is empty', () => {
    const prompt = buildChatSystemPrompt({
      orgName: 'X',
      vertical: 'restaurant',
      role: 'staff',
      capabilities: [],
    });
    expect(prompt).toMatch(/\(none\)/);
  });

  it('mentions edit-inventory in the prompt', () => {
    const prompt = buildChatSystemPrompt({
      orgName: 'Test',
      vertical: 'nursing_home',
      role: 'owner',
      capabilities: ['inventory.adjust'],
    });
    expect(prompt).toContain('edit-inventory');
    expect(prompt).toMatch(/primary_vendor|primary vendor/);
  });

  it('requires the product guide for navigation and forbids invented routes', () => {
    const prompt = buildChatSystemPrompt({
      orgName: 'Test',
      vertical: 'nursing_home',
      role: 'staff',
      capabilities: [],
    });
    expect(prompt).toMatch(/PRODUCT NAVIGATION/);
    expect(prompt).toContain('find-feature');
    expect(prompt).toMatch(/never invent a route/i);
    expect(prompt).toMatch(/no destination.*availability reason/i);
  });

  // The `rescan-rec` tool was removed: it ran the research engine on the
  // caller's RLS client (engine_upsert_savings_rec is service-role only), so it
  // spent real API budget and wrote nothing, and being a "read" tool it skipped
  // the owner/manager research gate. Re-scans now route through find-savings.
  // If the prompt ever names the dead tool again, the model will call something
  // that does not exist — guard both halves.
  it('routes a re-scan through find-savings and never names the removed rescan tool', () => {
    const prompt = buildChatSystemPrompt({
      orgName: 'Test',
      vertical: 'nursing_home',
      role: 'owner',
      capabilities: ['recommendation.research'],
    });
    expect(prompt).not.toContain('rescan-rec');
    expect(prompt).toMatch(/Rescan \/ re-check \/ refresh/);
    expect(prompt).toMatch(/find-savings for that ONE item/);
  });

  it('instructs a brief, direct response style (no fluff, no emoji, no unsolicited menus)', () => {
    const prompt = buildChatSystemPrompt({
      orgName: 'X',
      vertical: 'restaurant',
      role: 'owner',
      capabilities: [],
    });
    expect(prompt).toMatch(/# Response style/);
    expect(prompt).toMatch(/brief and direct/i);
    expect(prompt).toMatch(/no opener/i);
    expect(prompt).toMatch(/no emoji/i);
    expect(prompt).toMatch(/let me know if|unsolicited|next steps/i);
  });

  it('forbids interrogating the user about their own screen, and names the parity fields', () => {
    // Argus once told a user the app had a "display sync issue" and asked them
    // to name the items they could see. These lines are the fix; a prompt trim
    // must not quietly restore that behavior.
    const prompt = buildChatSystemPrompt({
      orgName: 'X',
      vertical: 'homeless_shelter',
      role: 'owner',
      capabilities: [],
    });
    expect(prompt).toMatch(/NEVER MAKE THE USER PROVE WHAT'S ON THEIR SCREEN/);
    expect(prompt).toMatch(/display sync issue/);
    expect(prompt).toContain('summary.buy');
    expect(prompt).toContain('summary.attention');
    // The honest escape hatch: scopes legitimately differ.
    expect(prompt).toMatch(/selected building/i);
    // A failed verdict read must never be presented as "ok".
    expect(prompt).toContain('verdictsUnavailable');
    expect(prompt).toContain('productVerdict');
    expect(prompt).toMatch(/parAssumed/);
  });

  it("tells Argus today's date so relative-date tool args resolve (e.g. snooze-rec until)", () => {
    const prompt = buildChatSystemPrompt({
      orgName: 'X',
      vertical: 'restaurant',
      role: 'owner',
      capabilities: [],
      now: new Date('2026-03-15T09:30:00Z'),
    });
    expect(prompt).toMatch(/today'?s date/i);
    expect(prompt).toContain('2026-03-15');
  });

  it('renders the date date-only (no time component) so the cached prefix is stable within a day', () => {
    const morning = buildChatSystemPrompt({
      orgName: 'X',
      vertical: 'restaurant',
      role: 'owner',
      capabilities: [],
      now: new Date('2026-03-15T01:00:00Z'),
    });
    const evening = buildChatSystemPrompt({
      orgName: 'X',
      vertical: 'restaurant',
      role: 'owner',
      capabilities: [],
      now: new Date('2026-03-15T23:00:00Z'),
    });
    expect(morning).toBe(evening);
  });

  it('is byte-identical regardless of capability order (cache-safe prefix)', () => {
    // The cached prompt prefix must be deterministic — capabilities arrive from
    // a DB query with no guaranteed row order, so a reorder must NOT change the
    // bytes, or prompt caching gets a fresh write every turn instead of a read.
    const base = {
      orgName: 'Acme',
      vertical: 'pharmacy' as const,
      role: 'owner' as const,
    };
    const a = buildChatSystemPrompt({
      ...base,
      capabilities: ['inventory.create', 'recommendation.act', 'vendor.manage'],
    });
    const b = buildChatSystemPrompt({
      ...base,
      capabilities: ['vendor.manage', 'inventory.create', 'recommendation.act'],
    });
    expect(a).toBe(b);
  });
});

const base = {
  orgName: 'Acme',
  vertical: 'homeless_shelter' as const,
  role: 'owner' as const,
  capabilities: [] as string[],
  now: new Date('2026-06-04T00:00:00Z'),
};

describe('buildChatSystemPrompt — pricing wording', () => {
  const p = buildChatSystemPrompt(base);
  it('tells Argus to lead with landed price and share the source link', () => {
    expect(p).toMatch(/landed price/i);
    expect(p).toMatch(/source link/i);
  });
});

describe('buildChatSystemPrompt — location awareness', () => {
  const p = buildChatSystemPrompt(base);
  it('tells Argus it CAN see locations and to report the room', () => {
    expect(p).toMatch(/location \(room\)/i);
    expect(p).toMatch(/NEVER claim you can't see locations or rooms/i);
  });
  it('routes "what\'s in <room>" to items-in-location', () => {
    expect(p).toContain('items-in-location');
  });
  it('frames search as fuzzy and forbids spelling-caveat deflections', () => {
    expect(p).toMatch(/search is fuzzy/i);
    expect(p).toMatch(/Do NOT invent spelling caveats/i);
  });
});

describe('buildChatSystemPrompt — price intelligence', () => {
  const p = buildChatSystemPrompt(base);
  it('routes price + savings-over-time questions to the new tools', () => {
    expect(p).toContain('item-prices');
    expect(p).toContain('savings-realized');
  });
  // savings-realized is money ALREADY saved on delivered, invoiced prices over
  // the last 12 months. The prompt once told Argus to call it projected annual
  // savings "locked in" by accepting recommendations, which misstated the number.
  it('describes realized savings as money already saved, never projected or locked in', () => {
    expect(p).toMatch(/money ALREADY saved over the last 12 months/);
    expect(p).not.toMatch(/locked in/i);
    expect(p).not.toMatch(/projected annual savings/i);
    // The loader counts any invoiced price drop and drops its oldest deliveries
    // past its read limit, so the figure is neither ProcureMate's alone nor exact
    // when truncated.
    expect(p).toMatch(/whatever caused it/);
    expect(p).toMatch(/"at least \$X" when truncated is true/);
  });
});

describe('buildChatSystemPrompt — recommended targets', () => {
  const p = buildChatSystemPrompt(base);
  // The seeder writes every target it sets as 'recommended' and re-sizes any
  // such row on the next run (planParSeeding); only a target a person chose is
  // skipped. The prompt once promised blanks-only and seeded targets that
  // stay put, so Argus described a narrower write than the card it staged.
  it('says seeding re-sizes targets an earlier recommendation set, not only blanks', () => {
    expect(p).toMatch(/seed-recommended-targets[^.]*re-sizes[^.]*earlier recommendation/);
    expect(p).not.toMatch(/fills in only the items that have no target/i);
    expect(p).not.toMatch(/never overwritten by a later recommendation/i);
  });
});

describe('buildChatSystemPrompt — hides internal identifiers (PM-190)', () => {
  const p = buildChatSystemPrompt(base);
  it('forbids surfacing internal tool names, capability keys, IDs, and error codes', () => {
    expect(p).toMatch(/INTERNAL NAMES ARE NEVER USER-FACING/);
    expect(p).toMatch(/never.*see/i);
    expect(p).toMatch(/plain language/i);
  });
  it('models plain-language phrasing instead of tool names (no "call rebalance-check" to users)', () => {
    expect(p).toMatch(/move stock between rooms/i);
    expect(p).toMatch(/cheaper vendor options/i);
  });
  it('refuses permission errors without naming the capability key (no "vision.accept" leak)', () => {
    expect(p).toMatch(/never name the internal capability/i);
    expect(p).toMatch(/never invent one/i);
    expect(p).toMatch(/ask an admin to enable it/i);
  });
});

describe('buildChatSystemPrompt — single confirmation (PM-170)', () => {
  const p = buildChatSystemPrompt(base);
  it('tells Argus the proposal card is the ONLY confirmation', () => {
    expect(p).toMatch(/WRITE TOOLS/);
    expect(p).toMatch(/only one|single confirmation|exactly one/i);
  });
  it('forbids asking a yes/no confirmation question before staging the card', () => {
    // The double-confirm bug: Argus asks "should I…?" in prose, then the card
    // asks again. The prompt must forbid that pre-ask outright.
    expect(p).toMatch(/do not.*ask|never ask/i);
    expect(p).toMatch(/double-?confirm/i);
  });
  it('tells Argus to stage the action immediately on an explicit command', () => {
    expect(p).toMatch(/immediately/i);
    expect(p).toMatch(/same turn/i);
  });

  // The rule used to name 10 of the 17 write tools, so the model had no
  // instruction that remember/forget/add-vendor/… also stage a card.
  it('names every registered write tool in the WRITE TOOLS rule', () => {
    const rule = /WRITE TOOLS: CALLING a write tool \(([^)]+)\)/.exec(p)?.[1];
    if (!rule) throw new Error('WRITE TOOLS rule not found');
    const named = rule.split(',').map((s) => s.trim());
    const registered = TOOLS.filter((t) => t.kind === 'write').map((t) => t.name);
    expect(registered.length).toBeGreaterThan(0);
    for (const name of registered) expect(named).toContain(name);
  });
});

describe('buildChatSystemPrompt — no dead guidance', () => {
  it('does not describe an add-inventory ambiguity error no code path produces', () => {
    // resolveOrCreateCanonical auto-creates on a miss; nothing returns
    // "<name> is ambiguous (matched: …)".
    expect(buildChatSystemPrompt(base)).not.toMatch(/is ambiguous \(matched/);
  });
});

describe('buildChatSystemPrompt — savings trend', () => {
  const p = buildChatSystemPrompt(base);
  it('routes available-savings-over-time to savings-trend, distinct from realized', () => {
    expect(p).toContain('savings-trend');
    expect(p).toContain('savings-realized');
    expect(p).toMatch(/available savings opportunity/i);
  });

  it('renders the standing-notes block when memories are provided, in order', () => {
    const prompt = buildChatSystemPrompt({
      orgName: 'Acme Clinic',
      vertical: 'medical_clinic',
      role: 'staff',
      capabilities: [],
      memories: ['Snack deliveries go in the Pantry', 'Prefers units in cases'],
    });
    expect(prompt).toContain('# Standing notes from this user');
    const a = prompt.indexOf('Snack deliveries go in the Pantry');
    const b = prompt.indexOf('Prefers units in cases');
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    // Honor-without-re-asking guidance rides with the block.
    expect(prompt).toMatch(/without re-asking/i);
  });

  it('omits the standing-notes block entirely when there are no memories', () => {
    const prompt = buildChatSystemPrompt({
      orgName: 'Acme Clinic',
      vertical: 'medical_clinic',
      role: 'staff',
      capabilities: [],
      memories: [],
    });
    expect(prompt).not.toContain('# Standing notes from this user');
  });

  it('guides the memory tools (remember / forget / list-memories)', () => {
    const prompt = buildChatSystemPrompt({
      orgName: 'Acme Clinic',
      vertical: 'medical_clinic',
      role: 'staff',
      capabilities: [],
    });
    expect(prompt).toMatch(/list-memories/);
    expect(prompt).toMatch(/remember/);
    expect(prompt).toMatch(/never store live inventory facts/i);
  });
});
