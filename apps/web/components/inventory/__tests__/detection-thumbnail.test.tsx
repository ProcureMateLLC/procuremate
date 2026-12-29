import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DetectionThumbnail } from '../detection-thumbnail';

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('<DetectionThumbnail>', () => {
  it('refreshes an expired signed URL once, then stops retrying automatically', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { url: 'https://example.test/fresh' } }), {
        status: 200,
      }),
    );
    render(
      <DetectionThumbnail
        resultId="result-1"
        initialUrl="https://example.test/expired"
        hasDurablePath
      />,
    );

    fireEvent.error(screen.getByRole('img', { name: /camera evidence/i }));
    await waitFor(() =>
      expect(screen.getByRole('img', { name: /camera evidence/i })).toHaveAttribute(
        'src',
        'https://example.test/fresh',
      ),
    );

    fireEvent.error(screen.getByRole('img', { name: /camera evidence/i }));
    expect(await screen.findByRole('button', { name: /load image/i })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('renders the evidence as a large responsive image', () => {
    render(
      <DetectionThumbnail
        resultId="result-1"
        initialUrl="https://example.test/evidence"
        hasDurablePath
        eager
      />,
    );

    const image = screen.getByRole('img', { name: /camera evidence/i });
    expect(image).toHaveAttribute('width', '960');
    expect(image).toHaveAttribute('height', '540');
    expect(image).toHaveClass('inv-camera-review-image');
    expect(image).toHaveAttribute('loading', 'eager');
  });
});
