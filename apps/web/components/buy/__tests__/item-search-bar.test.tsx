import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ItemSearchBar } from '../item-search-bar';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
beforeEach(() => {
  vi.useFakeTimers();
  window.history.replaceState(null, '', '/buy?filter=all&cart=saved#item');
});
afterEach(() => vi.useRealTimers());

it('commits search against the latest filter without losing cart or anchor', async () => {
  render(<ItemSearchBar />);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'gloves' } });
  window.history.pushState(null, '', '/buy?filter=again&cart=saved#item');
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(window.location.search).toBe('?filter=again&cart=saved&q=gloves');
  expect(window.location.hash).toBe('#item');
});

it('does not replay a pending search after browser Back', async () => {
  render(<ItemSearchBar />);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'gloves' } });
  window.history.replaceState(null, '', '/buy?filter=all&q=old');
  window.dispatchEvent(new PopStateEvent('popstate'));
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(window.location.search).toBe('?filter=all&q=old');
});
