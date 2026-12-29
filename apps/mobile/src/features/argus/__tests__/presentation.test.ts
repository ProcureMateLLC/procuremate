import { activityLabel, buildReadTrace, formatRelativeTime } from '../presentation';
import { ARGUS_SEED_PROMPTS, isArgusSeedPromptKey, resolveArgusSeedPrompt } from '../seed-prompts';

it('labels the shared evidence read without exposing internal tool names', () => {
  expect(activityLabel('item-intelligence')).toBe('Checking item evidence…');
  expect(buildReadTrace([{ tool: 'item-intelligence', resultCount: 1 }])).toEqual([
    'Checked item evidence',
  ]);
});

describe('Argus presentation', () => {
  it('uses plain-language activity without exposing unknown internal tool names', () => {
    expect(activityLabel('rebalance-check')).toBe('Working out buy vs. move…');
    expect(activityLabel('move-stock')).toBe('Preparing the transfer…');
    expect(activityLabel('secret-internal-tool')).toBe('Working…');
    expect(activityLabel('secret-internal-tool')).not.toContain('secret-internal-tool');
  });

  // These strings are the contract shared with the web loop, character for character.
  it('names the action-envelope tools the same way the web does', () => {
    expect(activityLabel('list-deliveries')).toBe("Checking what's waiting to be checked in…");
    expect(activityLabel('invite-teammate')).toBe('Preparing the invite…');
    expect(activityLabel('check-in-delivery')).toBe('Preparing the check-in…');
  });

  it('builds an ordered de-duplicated trace from only nameable reads', () => {
    expect(
      buildReadTrace([
        { tool: 'list-low-stock', resultCount: 2 },
        { tool: 'list-low-stock', resultCount: 2 },
        { tool: 'secret-internal-tool', resultCount: 1 },
        { tool: 'rebalance-check', resultCount: 3 },
        { tool: 'list-deliveries', resultCount: 1 },
      ]),
    ).toEqual([
      'Checked what needs attention',
      'Worked out buy vs. move',
      'Checked pending deliveries',
    ]);
  });

  it('formats recent and older timestamps without inventing unavailable time', () => {
    const now = Date.parse('2026-08-01T12:00:00.000Z');
    expect(formatRelativeTime('2026-08-01T11:59:40.000Z', now)).toBe('just now');
    expect(formatRelativeTime('2026-08-01T11:42:00.000Z', now)).toBe('18m ago');
    expect(formatRelativeTime('not-a-date', now)).toBe('time unavailable');
  });
});

describe('Home Argus prompt handoff', () => {
  it('exposes four allowlisted prompt keys and resolves server-bound prompt text locally', () => {
    expect(ARGUS_SEED_PROMPTS.map(({ key, label }) => [key, label])).toEqual([
      ['whats-low', "What's low?"],
      ['make-request', 'Make a request'],
      ['receive-delivery', 'Receive a delivery'],
      ['find-savings', 'Where can I save?'],
    ]);
    expect(resolveArgusSeedPrompt('whats-low')).toBe("What's running low right now?");
  });

  it('rejects arrays, raw free text, and unknown prompt keys', () => {
    expect(isArgusSeedPromptKey('whats-low')).toBe(true);
    expect(isArgusSeedPromptKey("What's low?")).toBe(false);
    expect(isArgusSeedPromptKey(['whats-low'])).toBe(false);
    expect(isArgusSeedPromptKey('unknown')).toBe(false);
  });
});
