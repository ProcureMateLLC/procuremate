import { describe, expect, it } from 'vitest';
import { updateChannel } from '../src/update-channel';

describe('updateChannel', () => {
  it('keeps one stable Windows channel', () => {
    expect(updateChannel('win32', 'x64')).toBe('latest');
  });

  it('separates macOS metadata by native helper architecture', () => {
    expect(updateChannel('darwin', 'x64')).toBe('latest-x64');
    expect(updateChannel('darwin', 'arm64')).toBe('latest-arm64');
  });
});
