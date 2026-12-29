import { describe, it, expect } from 'vitest';
import {
  buildItemOverviewPrompt,
  buildRecommendationPrompt,
  itemPagePrompts,
  inventoryListPrompts,
  roomPagePrompts,
  type SeededPrompt,
} from '../page-prompts';
import { TOOLS } from '../tools';
import { buildRestockArgusPrompt } from '@procuremate/shared-types';

const ALL: SeededPrompt[] = [
  ...itemPagePrompts('Nitrile Gloves'),
  ...inventoryListPrompts(),
  ...roomPagePrompts('Storage'),
];

describe('seeded page prompts', () => {
  // NOTE: this asserts the tools the prompts RELY ON still exist — it does not
  // prove a sentence routes to a tool (that is the model's call at answer
  // time). Named honestly after review flagged the stronger claim as
  // tautological. Its real value is catching a tool removal, which is exactly
  // what would silently break these chips.
  it('the tools these prompts rely on all still exist', () => {
    const required = [
      'list-low-stock',
      'rebalance-check',
      'biggest-opportunity',
      'should-i-buy',
      'item-prices',
      'timeline-activity',
      'items-in-location',
      // buildRestockArgusPrompt: which connected stores can order it, and the order card.
      'list-retailer-connections',
      'place-order',
    ];
    const names = new Set(TOOLS.map((t) => t.name));
    for (const tool of required) expect(names.has(tool)).toBe(true);
  });

  it('reads like something a person would type — no tool names or ids', () => {
    for (const { prompt, label } of ALL) {
      expect(prompt).not.toMatch(/list-low-stock|rebalance-check|find-savings|items-in-location/);
      expect(prompt).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      // Labels sit in a chip row, so they stay short; prompts are sent verbatim
      // as the user's message, so each must be a complete sentence. (A prompt
      // being no longer than its label is fine — some labels already are the
      // whole question.)
      expect(label.length).toBeLessThanOrEqual(32);
      expect(prompt).toMatch(/[.?]$/);
    }
  });

  it('has no duplicate chips within a single surface', () => {
    for (const surface of [itemPagePrompts('X'), inventoryListPrompts(), roomPagePrompts('Y')]) {
      expect(new Set(surface.map((s) => s.prompt)).size).toBe(surface.length);
    }
  });

  it('names the entity the page is about, so the answer is about that thing', () => {
    expect(
      itemPagePrompts('Nitrile Gloves').every((p) => p.prompt.includes('Nitrile Gloves')),
    ).toBe(true);
    expect(roomPagePrompts('Storage').every((p) => p.prompt.includes('Storage'))).toBe(true);
  });

  // list-low-stock reports facility-wide and takes no building argument, so a
  // building-scoped question would be one Argus cannot honour.
  it('does not promise a building scope the tools cannot honour', () => {
    for (const { prompt } of inventoryListPrompts()) {
      expect(prompt.toLowerCase()).not.toMatch(/\bin this building\b|\bthis facility only\b/);
    }
  });
});

describe('buildItemOverviewPrompt', () => {
  it('includes the room when known', () => {
    expect(buildItemOverviewPrompt({ name: 'Gloves', room: 'Pantry' })).toContain('in Pantry');
  });
  it('omits the room when unknown', () => {
    expect(buildItemOverviewPrompt({ name: 'Gloves', room: null })).not.toContain('in ');
  });
});

describe('buildRecommendationPrompt', () => {
  it('asks why that quantity and that vendor', () => {
    const p = buildRecommendationPrompt({
      name: 'Gloves',
      room: 'Pantry',
      recQty: 40,
      vendor: 'Acme',
    });
    expect(p).toContain('40 units');
    expect(p).toContain('Acme');
  });
  it('drops the vendor clause when there is no vendor', () => {
    const p = buildRecommendationPrompt({ name: 'Gloves', room: null, recQty: 1, vendor: null });
    // `toContain('1 unit')` alone is satisfied by "1 units" — the deleted
    // lib/inventory test caught that and the consolidated one regressed it.
    expect(p).toContain('1 unit');
    expect(p).not.toMatch(/\b1 units\b/);
    expect(p).not.toContain('undefined');
    expect(p).not.toContain('and why');
  });
  it('always offers the move alternative — buying is the last resort', () => {
    const p = buildRecommendationPrompt({ name: 'G', room: null, recQty: 2, vendor: null });
    expect(p.toLowerCase()).toContain('move stock');
  });
});

describe('buildRestockArgusPrompt', () => {
  it('names the product and the building it is for', () => {
    const p = buildRestockArgusPrompt({ name: 'Nitrile Gloves', building: 'North Wing' });
    expect(p).toBe(
      'Find the best option to restock Nitrile Gloves for North Wing that arrives before we run out.',
    );
  });

  it('leaves the building out when it is not known', () => {
    const p = buildRestockArgusPrompt({ name: 'Nitrile Gloves', building: null });
    expect(p).not.toContain(' for ');
    expect(p).toBe(
      'Find the best option to restock Nitrile Gloves that arrives before we run out.',
    );
  });

  it('trims the name, so a stray space never reaches the question', () => {
    expect(buildRestockArgusPrompt({ name: '  Gloves ', building: null })).toContain(
      'restock Gloves that',
    );
  });

  it('reads like something a person would type — a sentence, no ids or tool names', () => {
    const p = buildRestockArgusPrompt({ name: 'Gloves', building: 'Main building' });
    expect(p).toMatch(/\.$/);
    expect(p).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    for (const tool of TOOLS) expect(p).not.toContain(tool.name);
  });
});
