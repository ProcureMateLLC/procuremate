import { describe, expect, it, vi } from 'vitest';

const { redirectMock } = vi.hoisted(() => ({
  redirectMock: vi.fn((path: string) => {
    throw new Error(`redirect:${path}`);
  }),
}));

vi.mock('next/navigation', () => ({ redirect: redirectMock }));

import CameraDownloadPage from '../page';

describe('CameraDownloadPage', () => {
  it('sends old standalone-download links to the Desktop install page', () => {
    expect(() => CameraDownloadPage()).toThrow('redirect:/desktop');
    expect(redirectMock).toHaveBeenCalledExactlyOnceWith('/desktop');
  });
});
