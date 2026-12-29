import { describe, it, expect } from 'vitest';
import { signalsFor, deriveSuggestions, MAX_SUGGESTIONS } from '../suggestions';

describe('signalsFor', () => {
  it('reads a MOVE straight off the engine decision', () => {
    expect(
      signalsFor('rebalance-check', {
        matched: true,
        productName: 'Nitrile Gloves',
        decisions: [
          {
            action: 'move',
            buyQty: null,
            moves: [{ from: 'Pantry', to: 'Storage', quantity: 12 }],
          },
        ],
      }),
    ).toEqual([
      { kind: 'move', product: 'Nitrile Gloves', from: 'Pantry', to: 'Storage', quantity: 12 },
    ]);
  });

  it('reads a BUY off the engine decision', () => {
    expect(
      signalsFor('rebalance-check', {
        matched: true,
        productName: 'Bandages',
        decisions: [{ action: 'buy', buyQty: 40, moves: [] }],
      }),
    ).toEqual([{ kind: 'buy', product: 'Bandages', quantity: 40 }]);
  });

  it('emits nothing when the engine says everything is fine', () => {
    expect(
      signalsFor('rebalance-check', {
        matched: true,
        productName: 'Soap',
        decisions: [{ action: 'ok', buyQty: null, moves: [] }],
      }),
    ).toEqual([]);
  });

  it('emits nothing when the product was not found', () => {
    expect(
      signalsFor('rebalance-check', { matched: false, productName: null, decisions: [] }),
    ).toEqual([]);
  });

  it('summarises the low-stock board by distinct product, matching the dashboard', () => {
    expect(
      signalsFor('list-low-stock', {
        items: [],
        summary: { buy: 16, move: 4, attention: 20, rooms: 7 },
        stockRowsWithPar: 12,
        stockRowsTotal: 54,
      }),
    ).toEqual([
      { kind: 'restock-count', products: 16 },
      { kind: 'movable-count', products: 4 },
    ]);
  });

  it('flags an org with no pars set, the highest-value fix there is', () => {
    expect(
      signalsFor('list-low-stock', {
        items: [],
        summary: { buy: 3, move: 0, attention: 3, rooms: 1 },
        stockRowsWithPar: 0,
        stockRowsTotal: 54,
      }),
    ).toContainEqual({ kind: 'no-par' });
  });

  it('reads available savings', () => {
    expect(signalsFor('savings-summary', { totalAnnualSavings: 2400, recCount: 5 })).toEqual([
      { kind: 'savings', total: 2400, count: 5 },
    ]);
  });

  it('turns a trusted feature match into an open-page destination', () => {
    const destination = {
      kind: 'product' as const,
      path: '/requests' as const,
      mobile: { kind: 'native' as const, destination: { screen: 'requests' as const } },
    };
    expect(
      deriveSuggestions(
        signalsFor('find-feature', {
          matched: true,
          feature: { title: 'Supply requests', destination },
        }),
      ),
    ).toEqual([
      {
        label: 'Open Supply requests',
        prompt: 'Open Supply requests',
        destination,
      },
    ]);
  });

  it('offers the exact matching item as a typed entity destination', () => {
    expect(
      deriveSuggestions(
        signalsFor('search-inventory', {
          items: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              display_name: 'Nitrile Gloves',
            },
          ],
        }),
      )[0],
    ).toMatchObject({
      label: 'Open Nitrile Gloves',
      destination: { kind: 'item', itemId: '11111111-1111-4111-8111-111111111111' },
    });
  });

  it('withholds open actions for unavailable features and untrusted paths', () => {
    expect(
      signalsFor('find-feature', {
        matched: true,
        feature: { title: 'Camera setup', destination: null },
      }),
    ).toEqual([]);
    expect(
      signalsFor('find-feature', {
        matched: true,
        feature: {
          title: 'Bad route',
          destination: {
            kind: 'product',
            path: 'https://evil.example',
            mobile: { kind: 'native', destination: { screen: 'home' } },
          },
        },
      }),
    ).toEqual([]);
  });

  it('ignores a savings total of zero — there is nothing to offer', () => {
    expect(signalsFor('savings-summary', { totalAnnualSavings: 0, recCount: 0 })).toEqual([]);
  });

  // The data crossing this boundary is `unknown` at the type level and comes
  // back from a DB read, so a shape surprise must degrade to "no chips" rather
  // than throw and take the whole turn down.
  it('never throws on an unexpected shape', () => {
    for (const bad of [null, undefined, 42, 'nope', {}, { decisions: 'no' }, { summary: null }]) {
      expect(() => signalsFor('rebalance-check', bad)).not.toThrow();
      expect(() => signalsFor('list-low-stock', bad)).not.toThrow();
      expect(() => signalsFor('savings-summary', bad)).not.toThrow();
    }
  });

  it('emits nothing for a tool with no follow-up of its own', () => {
    expect(signalsFor('list-memories', { items: [] })).toEqual([]);
  });
});

describe('deriveSuggestions', () => {
  it('offers the move first — moving beats buying', () => {
    const [first] = deriveSuggestions([
      { kind: 'restock-count', products: 16 },
      { kind: 'move', product: 'Nitrile Gloves', from: 'Pantry', to: 'Storage', quantity: 12 },
    ]);
    expect(first?.label).toBe('Move 12 to Storage');
    expect(first?.prompt).toBe('Move 12 Nitrile Gloves from Pantry to Storage');
    expect(first?.tone).toBe('move');
  });

  it('turns a buy into an ask about ordering, never an order', () => {
    const [first] = deriveSuggestions([{ kind: 'buy', product: 'Bandages', quantity: 40 }]);
    expect(first?.prompt).toMatch(/Bandages/);
    expect(first?.tone).toBeUndefined();
  });

  it('offers to set target levels when none exist', () => {
    const labels = deriveSuggestions([{ kind: 'no-par' }]).map((s) => s.label);
    expect(labels.join(' ')).toMatch(/target level/i);
  });

  it('offers the restock list and the savings view', () => {
    const s = deriveSuggestions([
      { kind: 'restock-count', products: 16 },
      { kind: 'savings', total: 2400, count: 5 },
    ]);
    expect(s.map((x) => x.label)).toEqual(['See what to order', 'Show the biggest savings']);
  });

  it('says nothing when the engine found nothing to do', () => {
    expect(deriveSuggestions([])).toEqual([]);
    expect(deriveSuggestions([{ kind: 'movable-count', products: 0 }])).toEqual([]);
  });

  it('never offers more than the cap', () => {
    const s = deriveSuggestions([
      { kind: 'move', product: 'A', from: 'X', to: 'Y', quantity: 1 },
      { kind: 'no-par' },
      { kind: 'restock-count', products: 9 },
      { kind: 'savings', total: 100, count: 2 },
      { kind: 'movable-count', products: 3 },
    ]);
    expect(s.length).toBeLessThanOrEqual(MAX_SUGGESTIONS);
  });

  it('de-duplicates repeated signals into one chip', () => {
    const s = deriveSuggestions([
      { kind: 'restock-count', products: 16 },
      { kind: 'restock-count', products: 16 },
    ]);
    expect(s).toHaveLength(1);
  });

  // A chip's prompt is sent verbatim as the user's next message, so it must read
  // like something a person would type — never a tool name or an id.
  it('never puts an internal name or id in a prompt', () => {
    const s = deriveSuggestions([
      { kind: 'move', product: 'Nitrile Gloves', from: 'Pantry', to: 'Storage', quantity: 12 },
      { kind: 'restock-count', products: 4 },
      { kind: 'savings', total: 10, count: 1 },
    ]);
    for (const chip of s) {
      expect(chip.prompt).not.toMatch(/[a-z]+-[a-z]+-[a-z]+|rebalance-check|find-savings/);
      expect(chip.prompt).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
    }
  });
});

describe('signalsFor — multi-building products', () => {
  // decideAllReorders returns one decision per (building, product) and never
  // pulls surplus across buildings, so a building that is net short genuinely
  // must buy. combineVerdicts rolls up restock > move for exactly that reason.
  // An earlier revision scanned for a move first, so this case produced a
  // "Move …" chip while the Inventory pill and Buy board said restock.
  it('prefers the BUY when one building is short and another can rebalance', () => {
    expect(
      signalsFor('rebalance-check', {
        matched: true,
        productName: 'Nitrile Gloves',
        decisions: [
          { action: 'move', buyQty: null, moves: [{ from: 'Pantry', to: 'Storage', quantity: 4 }] },
          { action: 'buy', buyQty: 40, moves: [] },
        ],
      }),
    ).toEqual([{ kind: 'buy', product: 'Nitrile Gloves', quantity: 40 }]);
  });

  it('still offers the move when no building needs a purchase', () => {
    expect(
      signalsFor('rebalance-check', {
        matched: true,
        productName: 'Nitrile Gloves',
        decisions: [
          { action: 'ok', buyQty: null, moves: [] },
          { action: 'move', buyQty: null, moves: [{ from: 'Pantry', to: 'Storage', quantity: 4 }] },
        ],
      }),
    ).toEqual([
      { kind: 'move', product: 'Nitrile Gloves', from: 'Pantry', to: 'Storage', quantity: 4 },
    ]);
  });
});
