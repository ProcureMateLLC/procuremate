import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ReorderPointStepper } from '../reorder-point-stepper';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));
// Passthrough the tooltip so we test the control, not Radix.
vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
}));

const okFetch = () =>
  Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, data: {} }) });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn(okFetch);
  globalThis.fetch = fetchMock as never;
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

const raise = () => screen.getByRole('button', { name: /raise the target level/i });

describe('<ReorderPointStepper>', () => {
  it('coalesces rapid taps into one PATCH of the final value', async () => {
    render(<ReorderPointStepper itemId="i1" value={5} />);
    fireEvent.click(raise());
    fireEvent.click(raise());
    fireEvent.click(raise());
    expect(fetchMock).not.toHaveBeenCalled(); // still within the debounce window

    await vi.advanceTimersByTimeAsync(700);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/inventory/i1');
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ reorder_point: 8 });
  });

  it('flushes a still-pending edit on unmount with keepalive (never silently lost)', () => {
    const { unmount } = render(<ReorderPointStepper itemId="i1" value={5} />);
    fireEvent.click(raise());
    expect(fetchMock).not.toHaveBeenCalled(); // debounce has not elapsed

    unmount();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/inventory/i1');
    expect((init as RequestInit).keepalive).toBe(true);
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ reorder_point: 6 });
  });

  it('does not fire on unmount when nothing is pending', () => {
    const { unmount } = render(<ReorderPointStepper itemId="i1" value={5} />);
    unmount();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
