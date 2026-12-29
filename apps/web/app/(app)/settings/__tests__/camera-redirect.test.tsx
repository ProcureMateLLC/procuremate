import { describe, expect, it, vi } from 'vitest';

const { redirectMock } = vi.hoisted(() => ({
  redirectMock: vi.fn((destination: string) => {
    throw new Error(`redirect:${destination}`);
  }),
}));

vi.mock('next/navigation', () => ({ redirect: redirectMock }));

import SettingsPage from '../page';

describe('legacy Settings camera entry', () => {
  it('opens the canonical camera hub instead of rendering the retired pane', async () => {
    await expect(
      SettingsPage({ searchParams: Promise.resolve({ tab: 'cameras' }) }),
    ).rejects.toThrow('redirect:/settings/cameras');
    expect(redirectMock).toHaveBeenCalledWith('/settings/cameras');
  });
});
