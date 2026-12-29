import { describe, it, expect, vi } from 'vitest';
import { topCatalogMatch } from '../catalog-match';

interface QueryResult {
  data: unknown;
  error: unknown;
}

/** A minimal thenable query builder: select/in/eq/is chain → resolves to result. */
function query(result: QueryResult) {
  const b = {
    select: () => b,
    in: () => b,
    eq: () => b,
    is: () => b,
    or: () => b,
    ilike: () => b,
    then: (resolve: (r: QueryResult) => void) => resolve(result),
  };
  return b;
}

function supa(opts: {
  identifiers?: QueryResult;
  aliases?: QueryResult;
  items?: QueryResult;
  fuzzy?: QueryResult;
}) {
  const client = {
    from: (table: string) =>
      query(
        table === 'item_identifiers'
          ? (opts.identifiers ?? { data: [], error: null })
          : table === 'org_item_aliases'
            ? (opts.aliases ?? { data: [], error: null })
            : (opts.items ?? { data: [], error: null }),
      ),
    rpc: vi.fn().mockResolvedValue(opts.fuzzy ?? { data: [], error: null }),
  };
  return client as unknown as Parameters<typeof topCatalogMatch>[0];
}

describe('topCatalogMatch', () => {
  it('scopes service reads and prefers the tenant’s code over a curated global code', async () => {
    const ids = query({
      data: [
        { canonical_item_id: 'own', identifier_value: '123', organization_id: 'org' },
        { canonical_item_id: 'global', identifier_value: '123', organization_id: null },
      ],
      error: null,
    });
    const scope = vi.spyOn(ids, 'or');
    const items = query({ data: [{ id: 'stock', display_name: 'Tenant product' }], error: null });
    const chosen = vi.spyOn(items, 'in');
    const client = { from: (table: string) => (table === 'item_identifiers' ? ids : items) };
    expect(await topCatalogMatch(client as never, 'org', 'product', ['123'])).toMatchObject({
      id: 'stock',
      via: 'code',
    });
    expect(scope).toHaveBeenCalledWith(
      'organization_id.eq.org,and(organization_id.is.null,is_curated.eq.true)',
    );
    expect(chosen).toHaveBeenCalledWith('canonical_item_id', ['own']);
  });
  it('matches by CODE first (exact, single org item)', async () => {
    const client = supa({
      identifiers: { data: [{ canonical_item_id: 'c1' }], error: null },
      items: { data: [{ id: 'i1', display_name: 'Poland Spring 24pk' }], error: null },
      // fuzzy would also hit, but code wins:
      fuzzy: { data: [{ id: 'nope', display_name: 'Wrong', score: 0.9 }], error: null },
    });
    const m = await topCatalogMatch(client, 'org', 'poland spring water', ['012345678905']);
    expect(m).toEqual({ id: 'i1', name: 'Poland Spring 24pk', score: 1, via: 'code' });
  });

  it('falls back to NAME when the code maps to multiple org items (ambiguous)', async () => {
    const client = supa({
      identifiers: { data: [{ canonical_item_id: 'c1' }], error: null },
      items: {
        data: [
          { id: 'i1', display_name: 'A' },
          { id: 'i2', display_name: 'B' },
        ],
        error: null,
      },
      fuzzy: { data: [{ id: 'n1', display_name: 'Name Match', score: 0.8 }], error: null },
    });
    const m = await topCatalogMatch(client, 'org', 'something', ['012345678905']);
    expect(m).toEqual({ id: 'n1', name: 'Name Match', score: 0.8, via: 'name' });
  });

  // PM-411: an alias learned in camera review must teach photo scans too.
  it('matches a learned ALIAS when code misses, adopting the org item', async () => {
    const client = supa({
      aliases: { data: [{ canonical_item_id: 'c9' }], error: null },
      items: { data: [{ id: 'i9', display_name: 'Nitrile Gloves M' }], error: null },
      fuzzy: { data: [{ id: 'nope', display_name: 'Wrong', score: 0.9 }], error: null },
    });
    const m = await topCatalogMatch(client, 'org', 'purple exam gloves', []);
    expect(m).toEqual({ id: 'i9', name: 'Nitrile Gloves M', score: 0.95, via: 'alias' });
  });

  it('CODE still wins over an alias', async () => {
    const client = supa({
      identifiers: { data: [{ canonical_item_id: 'c1' }], error: null },
      aliases: { data: [{ canonical_item_id: 'c9' }], error: null },
      items: { data: [{ id: 'i1', display_name: 'Poland Spring 24pk' }], error: null },
    });
    const m = await topCatalogMatch(client, 'org', 'water', ['012345678905']);
    expect(m?.via).toBe('code');
  });

  it('falls back to NAME when the alias resolves to multiple org items', async () => {
    const client = supa({
      aliases: { data: [{ canonical_item_id: 'c9' }], error: null },
      items: {
        data: [
          { id: 'i1', display_name: 'A' },
          { id: 'i2', display_name: 'B' },
        ],
        error: null,
      },
      fuzzy: { data: [{ id: 'n1', display_name: 'Name Match', score: 0.8 }], error: null },
    });
    const m = await topCatalogMatch(client, 'org', 'taught wording', []);
    expect(m).toEqual({ id: 'n1', name: 'Name Match', score: 0.8, via: 'name' });
  });

  it('an alias lookup failure falls through to NAME instead of throwing', async () => {
    const client = supa({
      aliases: { data: null, error: { message: 'boom' } },
      fuzzy: { data: [{ id: 'n1', display_name: 'Broth', score: 0.6 }], error: null },
    });
    const m = await topCatalogMatch(client, 'org', 'soup', []);
    expect(m).toEqual({ id: 'n1', name: 'Broth', score: 0.6, via: 'name' });
  });

  it('uses NAME match when there are no codes', async () => {
    const client = supa({
      fuzzy: { data: [{ id: 'n1', display_name: 'Broth', score: 0.6 }], error: null },
    });
    const m = await topCatalogMatch(client, 'org', 'soup', []);
    expect(m).toEqual({ id: 'n1', name: 'Broth', score: 0.6, via: 'name' });
  });

  it('returns null when the name match is too weak', async () => {
    const client = supa({
      fuzzy: { data: [{ id: 'n1', display_name: 'Broth', score: 0.1 }], error: null },
    });
    expect(await topCatalogMatch(client, 'org', 'soup', [])).toBeNull();
  });

  it('promotes a catalog name found whole inside the scanned name', async () => {
    // The measured gain (PM-441): vendor wording contains the catalog's short
    // name, but trigram similarity between them is poor. Containment outranks
    // the fuzzy score it was buried under.
    const client = supa({
      fuzzy: {
        data: [
          { id: 'n9', display_name: 'Sterilization Pouch', score: 0.42 },
          { id: 'n1', display_name: 'Exam Gloves', score: 0.31 },
        ],
        error: null,
      },
    });
    const m = await topCatalogMatch(client, 'org', 'Nitrile Exam Gloves Medium 100ct', []);
    expect(m).toEqual({ id: 'n1', name: 'Exam Gloves', score: 0.9, via: 'name' });
  });

  it('falls through when two catalog items are both contained', async () => {
    // "Gloves M" and "Gloves L" both inside one scanned name. Picking either is
    // worse than picking neither, so the fuzzy top hit stands.
    const client = supa({
      fuzzy: {
        data: [
          { id: 'a', display_name: 'Exam Gloves', score: 0.6 },
          { id: 'b', display_name: 'Gloves', score: 0.5 },
        ],
        error: null,
      },
    });
    const m = await topCatalogMatch(client, 'org', 'Nitrile Exam Gloves Medium', []);
    expect(m).toEqual({ id: 'a', name: 'Exam Gloves', score: 0.6, via: 'name' });
  });
});

/**
 * Room-scoped matching. Both lookups above are org-wide, which is right for
 * naming a product and wrong for counting a shelf: the same product in three
 * rooms is three rows, and a count written against the wrong one is a silent
 * inventory error. These cover the re-resolution that prevents it.
 */
describe('topCatalogMatch scoped to a room', () => {
  /** A builder whose `inventory_items` reads answer in call order. */
  function roomAware(itemReads: QueryResult[], fuzzy: QueryResult) {
    let itemCall = 0;
    const build = (result: QueryResult) => {
      const b = {
        select: () => b,
        in: () => b,
        eq: () => b,
        is: () => b,
        or: () => b,
        maybeSingle: () => Promise.resolve(result),
        then: (resolve: (r: QueryResult) => void) => resolve(result),
      };
      return b;
    };
    const client = {
      from: (table: string) =>
        table === 'item_identifiers' || table === 'org_item_aliases'
          ? build({ data: [], error: null })
          : build(itemReads[itemCall++] ?? { data: null, error: null }),
      rpc: vi.fn().mockResolvedValue(fuzzy),
    };
    return client as unknown as Parameters<typeof topCatalogMatch>[0];
  }

  const fuzzyHit = {
    data: [{ id: 'other-room-row', display_name: 'Gloves', score: 0.9 }],
    error: null,
  };

  it('keeps the match when the matched row already lives in the room', async () => {
    const client = roomAware(
      [{ data: { canonical_item_id: 'c1', room_id: 'room-1' }, error: null }],
      fuzzyHit,
    );
    expect(await topCatalogMatch(client, 'org', 'gloves', [], 'room-1')).toEqual({
      id: 'other-room-row',
      name: 'Gloves',
      score: 0.9,
      via: 'name',
    });
  });

  it('re-resolves to the same product row that sits in the scanned room', async () => {
    const client = roomAware(
      [
        { data: { canonical_item_id: 'c1', room_id: 'room-2' }, error: null },
        { data: { id: 'room-1-row', display_name: 'Gloves (stockroom)' }, error: null },
      ],
      fuzzyHit,
    );
    expect(await topCatalogMatch(client, 'org', 'gloves', [], 'room-1')).toEqual({
      id: 'room-1-row',
      name: 'Gloves (stockroom)',
      score: 0.9,
      via: 'name',
    });
  });

  it('yields null when the product is not stocked in the scanned room', async () => {
    const client = roomAware(
      [
        { data: { canonical_item_id: 'c1', room_id: 'room-2' }, error: null },
        { data: null, error: null },
      ],
      fuzzyHit,
    );
    expect(await topCatalogMatch(client, 'org', 'gloves', [], 'room-1')).toBeNull();
  });

  // A row with no canonical id is unique to its room, so it can never stand in
  // for the same product somewhere else.
  it('yields null for an unmergeable row in another room', async () => {
    const client = roomAware(
      [{ data: { canonical_item_id: null, room_id: 'room-2' }, error: null }],
      fuzzyHit,
    );
    expect(await topCatalogMatch(client, 'org', 'gloves', [], 'room-1')).toBeNull();
  });

  it('leaves org-wide behaviour untouched when no room is named', async () => {
    const client = roomAware([], fuzzyHit);
    expect(await topCatalogMatch(client, 'org', 'gloves', [])).toEqual({
      id: 'other-room-row',
      name: 'Gloves',
      score: 0.9,
      via: 'name',
    });
  });
});
