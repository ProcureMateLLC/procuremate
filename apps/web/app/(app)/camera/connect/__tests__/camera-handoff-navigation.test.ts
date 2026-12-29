import { describe, expect, it, vi } from 'vitest';
import { replaceCurrentLocation } from '../_components/camera-handoff-navigation';

describe('Camera Helper handoff navigation', () => {
  it('replaces the current history entry instead of adding a stale handoff page', () => {
    const replace = vi.fn();

    replaceCurrentLocation({ replace }, 'http://127.0.0.1:47615/setup#assertion=signed');

    expect(replace).toHaveBeenCalledWith('http://127.0.0.1:47615/setup#assertion=signed');
  });
});
