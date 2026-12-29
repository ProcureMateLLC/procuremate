import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { loadScriptedStreamingAnthropic } from '../anthropic-stream';

vi.mock('node:fs', () => {
  const readFileSync = vi.fn();
  return { readFileSync, default: { readFileSync } };
});

describe('loadScriptedStreamingAnthropic', () => {
  it('streams the text block then resolves the final message', async () => {
    (readFileSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue(
      JSON.stringify([
        { content: [{ type: 'text', text: 'Hello world' }], stop_reason: 'end_turn' },
      ]),
    );
    const sa = loadScriptedStreamingAnthropic('/fake/path.json');
    const turn = sa.streamMessage({} as never);
    const deltas: string[] = [];
    turn.onText((d) => deltas.push(d));
    const final = await turn.finalMessage();
    expect(deltas.join('')).toBe('Hello world');
    expect(final.stop_reason).toBe('end_turn');
    expect(final.content[0]).toMatchObject({ type: 'text', text: 'Hello world' });
  });
});
