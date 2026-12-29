import { describe, it, expect } from 'vitest';
import {
  activityLabel,
  readTraceLabel,
  buildReadTrace,
  ACTIVITY_LABEL_KEYS,
  READ_TRACE_KEYS,
} from '../activity-labels';
import { TOOLS } from '../tools';

describe('activity labels', () => {
  // The drift guard this module exists for. The old inline map covered 9 of 19
  // read tools and no writes, so rebalance-check — the buy-vs-move decision the
  // product is built around — showed as "Working…". A new tool must not be able
  // to ship without a label.
  it('has a present-tense label for every registered tool', () => {
    const missing = TOOLS.filter((t) => !ACTIVITY_LABEL_KEYS.includes(t.name)).map((t) => t.name);
    expect(missing).toEqual([]);
  });

  it('has a past-tense trace label for every read tool', () => {
    const missing = TOOLS.filter((t) => t.kind === 'read' && !READ_TRACE_KEYS.includes(t.name)).map(
      (t) => t.name,
    );
    expect(missing).toEqual([]);
  });

  it('has no labels for tools that no longer exist', () => {
    const names = new Set(TOOLS.map((t) => t.name));
    expect(ACTIVITY_LABEL_KEYS.filter((k) => !names.has(k))).toEqual([]);
    expect(READ_TRACE_KEYS.filter((k) => !names.has(k))).toEqual([]);
  });

  // The system prompt forbids showing tool names, capability keys and ids to the
  // user. This map is the one place that could leak them through the UI rather
  // than through the model, so assert it directly.
  it('never leaks an internal tool or capability name to the user', () => {
    for (const name of ACTIVITY_LABEL_KEYS) {
      const label = activityLabel(name);
      expect(label).not.toContain(name);
      expect(label).not.toMatch(/[a-z]+\.[a-z_]+/); // capability keys like inventory.create
    }
    for (const name of READ_TRACE_KEYS) {
      expect(readTraceLabel(name)).not.toContain(name);
    }
  });

  it('falls back to a neutral label for an unknown tool', () => {
    expect(activityLabel('not-a-tool')).toBe('Working…');
  });

  it('returns null rather than a placeholder for an untraceable tool', () => {
    expect(readTraceLabel('add-inventory')).toBeNull();
    expect(readTraceLabel('not-a-tool')).toBeNull();
  });
});

describe('buildReadTrace', () => {
  it('names each read that ran, in order', () => {
    expect(buildReadTrace([{ tool: 'search-inventory' }, { tool: 'rebalance-check' }])).toEqual([
      'Searched inventory',
      'Worked out buy vs. move',
    ]);
  });

  it('de-duplicates a tool the loop called more than once', () => {
    expect(
      buildReadTrace([
        { tool: 'search-inventory' },
        { tool: 'search-inventory' },
        { tool: 'list-low-stock' },
      ]),
    ).toEqual(['Searched inventory', 'Checked what needs attention']);
  });

  it('omits writes, which are described by their proposal card instead', () => {
    expect(buildReadTrace([{ tool: 'search-inventory' }, { tool: 'move-stock' }])).toEqual([
      'Searched inventory',
    ]);
  });

  it('is empty when nothing nameable ran, so no empty trace renders', () => {
    expect(buildReadTrace([])).toEqual([]);
    expect(buildReadTrace([{ tool: 'move-stock' }])).toEqual([]);
  });
});
