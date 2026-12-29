import { describe, it, expect } from 'vitest';
import { safeRedirectPath } from '../safe-redirect';

const TAB = String.fromCharCode(9);
const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);

describe('safeRedirectPath', () => {
  it('keeps legit same-origin relative paths', () => {
    expect(safeRedirectPath('/dashboard')).toBe('/dashboard');
    expect(safeRedirectPath('/inventory?tab=low&x=1')).toBe('/inventory?tab=low&x=1');
    expect(safeRedirectPath('/buy#savings')).toBe('/buy#savings');
  });

  it('falls back to /dashboard for empty/missing input', () => {
    expect(safeRedirectPath(null)).toBe('/dashboard');
    expect(safeRedirectPath(undefined)).toBe('/dashboard');
    expect(safeRedirectPath('')).toBe('/dashboard');
  });

  it('rejects protocol-relative and absolute off-origin targets', () => {
    expect(safeRedirectPath('//evil.com')).toBe('/dashboard');
    expect(safeRedirectPath('https://evil.com')).toBe('/dashboard');
    expect(safeRedirectPath('http://evil.com/path')).toBe('/dashboard');
    expect(safeRedirectPath('\\/evil.com')).toBe('/dashboard');
  });

  it('rejects control-char smuggling that string-prefix checks miss', () => {
    // Browsers strip tab/LF/CR before parsing → these collapse to //evil.com.
    expect(safeRedirectPath('/' + TAB + '/evil.com')).toBe('/dashboard');
    expect(safeRedirectPath('/' + LF + '/evil.com')).toBe('/dashboard');
    expect(safeRedirectPath('/' + CR + '/evil.com')).toBe('/dashboard');
    expect(safeRedirectPath('/' + TAB + '\\evil.com')).toBe('/dashboard');
  });

  it('honors a server-supplied origin and returns only the relative path', () => {
    expect(safeRedirectPath('/dashboard', 'https://app.example.com')).toBe('/dashboard');
    // absolute URL matching the real origin → reduced to its relative path
    expect(safeRedirectPath('https://app.example.com/buy', 'https://app.example.com')).toBe('/buy');
    // absolute URL to a different host → rejected
    expect(safeRedirectPath('https://evil.com/buy', 'https://app.example.com')).toBe('/dashboard');
  });

  it.each(['/.//evil.com', '/..//evil.com', '/%2e//evil.com', '/a/..//evil.com'])(
    'rejects a normalized path that becomes an off-origin navigation: %s',
    (target) => {
      const path = safeRedirectPath(target, 'https://app.example.com');
      expect(path).toBe('/dashboard');
      expect(new URL(path, 'https://app.example.com').origin).toBe('https://app.example.com');
    },
  );
});
