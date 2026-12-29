import { describe, it, expect } from 'vitest';
import { buildClaudeHistory, MAX_HISTORY_MESSAGES, type StoredChatRow } from '../history';
import type { AnthropicBlock } from '../anthropic-stream';

const u = (content: string): StoredChatRow => ({ role: 'user', content, payload: null });
const a = (content: string, payload: StoredChatRow['payload'] = null): StoredChatRow => ({
  role: 'assistant',
  content,
  payload,
});

describe('buildClaudeHistory', () => {
  it('maps a simple alternating thread', () => {
    const out = buildClaudeHistory([
      u('how much hand sanitizer?'),
      a('You have 24 units.', {
        kind: 'turn',
        readSummary: [{ tool: 'search-inventory', resultCount: 1 }],
      }),
    ]);
    expect(out).toEqual([
      { role: 'user', content: 'how much hand sanitizer?' },
      { role: 'assistant', content: 'You have 24 units.' },
    ]);
  });

  it('collapses consecutive assistant rows (turn + receipt) into one', () => {
    const out = buildClaudeHistory([
      u('review invoice X'),
      a("Here's what I'll do.", { kind: 'turn', proposal: undefined }),
      a('✓ Confirmed 1 line.', { kind: 'receipt', proposalRef: 'm1', status: 'confirmed' }),
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ role: 'user', content: 'review invoice X' });
    expect(out[1]?.role).toBe('assistant');
    expect(out[1]?.content).toContain("Here's what I'll do.");
    expect(out[1]?.content).toContain('✓ Confirmed 1 line.');
  });

  it('drops empty-content rows', () => {
    const out = buildClaudeHistory([u('hi'), a(''), u('still there?')]);
    // a('') dropped; the two user rows then collapse into one.
    expect(out).toEqual([{ role: 'user', content: 'hi\n\nstill there?' }]);
  });

  it('drops a leading assistant row (must start with user)', () => {
    const out = buildClaudeHistory([a('welcome!'), u('hello')]);
    expect(out).toEqual([{ role: 'user', content: 'hello' }]);
  });

  it('keeps a trailing user row (runChatTurn merges the new message into it)', () => {
    const out = buildClaudeHistory([u('first'), a('reply'), u('orphaned with no reply')]);
    expect(out).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'orphaned with no reply' },
    ]);
  });

  it('returns empty for an empty thread', () => {
    expect(buildClaudeHistory([])).toEqual([]);
  });

  const withFile = (content: string, path: string): StoredChatRow => ({
    role: 'user',
    content,
    payload: { kind: 'turn', attachment: { path, mime: 'image/jpeg', name: 'x.jpg' } },
  });

  it('replays a prior attachment as vision blocks on its user turn', () => {
    const img: AnthropicBlock = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: 'AAA' },
    };
    const out = buildClaudeHistory(
      [withFile('whats in this image', 'org/o/a.jpg'), a('Toothpaste.'), u('add it to supply')],
      new Map([['org/o/a.jpg', [img]]]),
    );
    expect(out[0]).toEqual({
      role: 'user',
      content: [img, { type: 'text', text: 'whats in this image' }],
    });
    expect(out[1]).toEqual({ role: 'assistant', content: 'Toothpaste.' });
    expect(out[2]).toEqual({ role: 'user', content: 'add it to supply' });
  });

  it('stays text-only (string content) when no attachment map is supplied', () => {
    expect(buildClaudeHistory([withFile('hi', 'org/o/a.jpg')])).toEqual([
      { role: 'user', content: 'hi' },
    ]);
  });

  it('windows to the most recent N and keeps a user-first start', () => {
    const rows: StoredChatRow[] = [];
    for (let i = 0; i < 40; i++) {
      rows.push(u(`u${i}`));
      rows.push(a(`a${i}`));
    }
    const out = buildClaudeHistory(rows);
    expect(out.length).toBeLessThanOrEqual(MAX_HISTORY_MESSAGES);
    expect(out[0]?.role).toBe('user');
  });
});
