import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PurchaseReviewDocument } from '../purchase-review-document';

afterEach(() => {
  vi.unstubAllGlobals();
});
describe('retained email business evidence preview', () => {
  it('labels derived evidence and renders hostile text without HTML or image execution', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('<script>attack()</script> not the original email', {
          headers: { 'content-type': 'text/plain' },
        }),
      ),
    );
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:local-fixture', revokeObjectURL: vi.fn() });
    const { container } = render(<PurchaseReviewDocument id="fixture" derived />);
    expect(
      await screen.findByText('<script>attack()</script> not the original email'),
    ).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Extracted email evidence' })).toBeTruthy();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByRole('link', { name: 'Open extracted evidence' })).toBeTruthy();
  });
});
