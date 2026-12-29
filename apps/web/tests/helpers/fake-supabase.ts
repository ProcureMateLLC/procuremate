/**
 * A Supabase client fake for loader tests that APPLIES the filters it is given.
 *
 * Arg-blind mocks pass just as happily when a loader drops its
 * `.eq('organization_id', …)` (see `cross-org.ts`), so this one keeps only the
 * rows that match `eq`, `in`, `lt`, `gte`, `gt('id', …)` and `limit`, as
 * PostgREST would (dates compare as ISO strings). A filter on a column a row
 * does not have leaves the row in. Each table's rows can depend on the selected
 * columns, which is how one table serves two different reads. `maybeSingle()`
 * answers with the first row left, or null.
 */

export type FakeCall = [string, ...unknown[]];

export interface FakeQuery {
  table: string;
  columns: string;
  calls: FakeCall[];
}

type Row = Record<string, unknown>;
type TableRows = Row[] | ((query: FakeQuery) => Row[]);

export interface FakeSupabase {
  sb: never;
  queries: FakeQuery[];
  rpcCalls: { fn: string; args: unknown }[];
}

/** The two reads `loadEligibleConsumption` makes of `inventory_changes`. */
export const UNDO_COLUMNS = 'id, undo_of_change_id';

export interface FakeOptions {
  failTable?: string;
  rpcError?: (fn: string) => unknown;
  /**
   * PostgREST's response cap (Supabase's max-rows is 1000): no response
   * carries more rows, and the rest are dropped without an error.
   */
  maxRows?: number;
}

export function fakeSupabase(
  tables: Record<string, TableRows>,
  options: FakeOptions = {},
): FakeSupabase {
  const queries: FakeQuery[] = [];
  const rpcCalls: FakeSupabase['rpcCalls'] = [];

  const from = (table: string) => {
    const query: FakeQuery = { table, columns: '', calls: [] };
    queries.push(query);
    const chain: Record<string, unknown> = {};
    for (const method of [
      'eq',
      'neq',
      'lt',
      'gte',
      'in',
      'is',
      'not',
      'or',
      'order',
      'limit',
      'gt',
    ]) {
      chain[method] = (...args: unknown[]) => {
        query.calls.push([method, ...args]);
        return chain;
      };
    }
    chain.select = (columns: string) => {
      query.columns = columns;
      return chain;
    };
    const run = (): Promise<{ data: Row[] | null; error: { message: string } | null }> => {
      if (table === options.failTable) {
        return Promise.resolve({ data: null, error: { message: `${table} unavailable` } });
      }
      const source = tables[table];
      if (source === undefined) return Promise.reject(new Error(`unexpected table ${table}`));
      const rows = applyFilters(typeof source === 'function' ? source(query) : source, query.calls);
      return Promise.resolve({ data: rows.slice(0, options.maxRows), error: null });
    };
    chain.then = (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
      run().then(resolve, reject);
    chain.maybeSingle = () => run().then(({ data, error }) => ({ data: data?.[0] ?? null, error }));
    return chain;
  };

  const rpc = (fn: string, args: unknown) => {
    rpcCalls.push({ fn, args });
    return Promise.resolve({ data: null, error: options.rpcError?.(fn) ?? null });
  };

  return { sb: { from, rpc } as never, queries, rpcCalls };
}

/**
 * The fake's `from`, for a test that hand-builds the rest of its client: hand
 * it the tables a filter-applying read should serve (`canonical_items` for the
 * keyset-paged catalog read) and route every other table to its own mock.
 */
export function fakeFrom(
  tables: Record<string, TableRows>,
  options: Pick<FakeOptions, 'failTable' | 'maxRows'> = {},
): (table: string) => unknown {
  return (fakeSupabase(tables, options).sb as { from: (table: string) => unknown }).from;
}

function applyFilters(rows: readonly Row[], calls: readonly FakeCall[]): Row[] {
  let out = [...rows];
  let limit: number | null = null;
  for (const [method, column, value] of calls) {
    if (typeof column !== 'string') continue;
    if (method === 'or')
      out = out.filter((row) => filterParts(column).some((part) => matchesLogic(row, part)));
    if (method === 'eq') out = out.filter((row) => !(column in row) || row[column] === value);
    if (method === 'in' && Array.isArray(value)) {
      out = out.filter((row) => !(column in row) || value.includes(row[column]));
    }
    if (method === 'gt' && column === 'id' && typeof value === 'string') {
      out = out.filter((row) => String(row.id) > value);
    }
    if (method === 'lt' || method === 'gte') {
      out = out.filter((row) => {
        const field = row[column];
        if (typeof field !== typeof value || field === null) return true;
        const [a, b] = [field as string | number, value as string | number];
        return method === 'lt' ? a < b : a >= b;
      });
    }
  }
  for (const [method, value] of calls) {
    if (method === 'limit' && typeof value === 'number') limit = value;
  }
  if (calls.some(([method, column]) => method === 'order' && column === 'id')) {
    out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }
  return limit === null ? out : out.slice(0, limit);
}

/** Test transport for the supported PostgREST logical filters; no argument-blind OR. */
function filterParts(expression: string): string[] {
  let depth = 0,
    start = 0;
  const parts: string[] = [];
  for (let i = 0; i < expression.length; i++) {
    if (expression[i] === '(') depth++;
    if (expression[i] === ')') depth--;
    if (expression[i] === ',' && depth === 0) {
      parts.push(expression.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(expression.slice(start));
  return parts;
}
export function matchesTestOr(row: Row, expression: string): boolean {
  return filterParts(expression).some((part) => matchesLogic(row, part));
}

function matchesLogic(row: Row, expression: string): boolean {
  if (expression.startsWith('and(') && expression.endsWith(')'))
    return filterParts(expression.slice(4, -1)).every((part) => matchesLogic(row, part));
  const match = /^([a-z_]+)\.(eq|gte|is)\.(.*)$/.exec(expression);
  if (!match) throw new Error('Unsupported test logical filter: ' + expression);
  const [, column, operator, literal] = match;
  const value = row[column!] ?? (column === 'is_historical' ? false : null);
  if (operator === 'is' && literal === 'null') return value === null;
  if (operator === 'eq')
    return value === (literal === 'true' ? true : literal === 'false' ? false : literal);
  if (operator === 'gte') return typeof value === 'string' && value >= literal!;
  throw new Error('Unsupported test logical operator');
}

/**
 * `inventory_changes` rows for a consumption read: the decreases for the change
 * read and the undo links for the undo read, told apart by the selected columns.
 */
export function consumptionTable(
  changes: readonly Row[],
  undos: readonly { id: string; undo_of_change_id: string; [key: string]: unknown }[] = [],
): (query: FakeQuery) => Row[] {
  return (query) => (query.columns === UNDO_COLUMNS ? [...undos] : [...changes]);
}

/** One `inventory_changes` row with the consumption columns, defaulting to a plain take. */
export function changeRow(
  id: string,
  itemId: string,
  delta: number,
  extra: Row = {},
): Row & { id: string } {
  return {
    id,
    organization_id: 'org-1',
    inventory_item_id: itemId,
    quantity_delta: delta,
    source: 'manual',
    transfer_id: null,
    created_at: new Date().toISOString(),
    ...extra,
  };
}

/**
 * The decreases every usage surface must tell apart, all on one item, and only
 * the take of 2 is consumption. A room-to-room move of 40, a take of 7 that was
 * undone (its correction is +7), the -5 correction that undid an add of 5, and
 * another org's take of 100 must never count.
 */
export function mixedDecreases(itemId: string, createdAt = new Date().toISOString()) {
  const at = { created_at: createdAt };
  const changes = [
    changeRow('c1', itemId, -2, at),
    changeRow('c2', itemId, -40, { ...at, source: 'internal_transfer', transfer_id: 't1' }),
    changeRow('c3', itemId, -7, at),
    changeRow('c4', itemId, 7, { ...at, source: 'correction', undo_of_change_id: 'c3' }),
    changeRow('c5', itemId, 5, at),
    changeRow('c6', itemId, -5, { ...at, source: 'correction', undo_of_change_id: 'c5' }),
    changeRow('c7', itemId, -100, { ...at, organization_id: 'org-2' }),
  ];
  const undos = changes
    .filter((row) => typeof row.undo_of_change_id === 'string')
    .map((row) => ({
      id: row.id,
      organization_id: row.organization_id,
      inventory_item_id: row.inventory_item_id,
      created_at: row.created_at,
      undo_of_change_id: row.undo_of_change_id as string,
    }));
  return { changes, undos, table: consumptionTable(changes, undos) };
}
