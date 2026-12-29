import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { ToastProvider, useToast } from '../toast';

/*
 * The hook API is a compatibility façade over Radix: 130+ call sites use
 * success/error/warning/info, so these pin that contract down. If a future
 * refactor changes the shape, this file fails before the app does.
 */

function Harness({ onReady }: { onReady: (t: ReturnType<typeof useToast>) => void }) {
  const toast = useToast();
  return (
    <button type="button" onClick={() => onReady(toast)}>
      fire
    </button>
  );
}

function renderToast() {
  let api: ReturnType<typeof useToast> | null = null;
  render(
    <ToastProvider>
      <Harness onReady={(t) => (api = t)} />
    </ToastProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'fire' }));
  return () => api as unknown as ReturnType<typeof useToast>;
}

describe('useToast façade', () => {
  it('renders a success toast with title and description', async () => {
    const get = renderToast();
    act(() => {
      get().success('Saved', 'Your changes are live.');
    });
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(screen.getByText('Your changes are live.')).toBeInTheDocument();
  });

  it('announces errors assertively and everything else politely', async () => {
    const get = renderToast();
    act(() => {
      get().error('Could not save');
    });
    await screen.findByText('Could not save');
    // Radix maps type="foreground" to an assertive live region — an error the
    // user must act on should interrupt, a success should not.
    expect(document.querySelector('[aria-live="assertive"]')).not.toBeNull();
  });

  it('dismisses via the close button', async () => {
    const get = renderToast();
    act(() => {
      get().success('Saved');
    });
    await screen.findByText('Saved');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    await waitFor(() => expect(screen.queryByText('Saved')).not.toBeInTheDocument());
  });

  it('renders an action button that runs its handler', async () => {
    const onUndo = vi.fn();
    const get = renderToast();
    act(() => {
      get().show({
        variant: 'success',
        title: 'Item removed',
        action: { label: 'Undo', onClick: onUndo },
      });
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(onUndo).toHaveBeenCalledTimes(1);
  });

  it('colors the action with the card text, so it stays readable in dark mode', async () => {
    const get = renderToast();
    act(() => {
      get().show({
        variant: 'success',
        title: 'Item removed',
        action: { label: 'Undo', onClick: vi.fn() },
      });
    });
    const undo = await screen.findByRole('button', { name: 'Undo' });
    // A fixed navy was about 1.2:1 on the dark card.
    expect(undo).toHaveClass('text-card-foreground');
    expect(undo).not.toHaveClass('text-navy');
  });

  it('promise() swaps loading for success and resolves the task value', async () => {
    const get = renderToast();
    let resolve!: (v: string) => void;
    const task = new Promise<string>((r) => (resolve = r));

    let out: Promise<string>;
    act(() => {
      out = get().promise(task, { loading: 'Saving…', success: 'Saved', error: 'Failed' });
    });
    expect(await screen.findByText('Saving…')).toBeInTheDocument();

    await act(async () => {
      resolve('ok');
      await task;
    });
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    await expect(out!).resolves.toBe('ok');
  });

  it('promise() shows the error message and still rejects for the caller', async () => {
    const get = renderToast();
    // Deferred, not Promise.reject(): a pre-rejected promise has no handler
    // attached at construction, which Node reports as an unhandled rejection.
    let reject!: (e: unknown) => void;
    const task = new Promise<never>((_, r) => (reject = r));

    let out: Promise<unknown>;
    act(() => {
      out = get().promise(task, { loading: 'Saving…', success: 'Saved', error: 'Failed' });
      // Mark it handled up front. Attaching this does not consume the rejection
      // for the `rejects` assertion below, but without it Node reports an
      // unhandled rejection in the window before that assertion runs.
      out.catch(() => undefined);
    });

    await act(async () => {
      reject(new Error('boom'));
      await task.catch(() => undefined);
    });

    expect(await screen.findByText('Failed')).toBeInTheDocument();
    // The rejection must propagate — swallowing it would hide failures from
    // callers that branch on it.
    await expect(out!).rejects.toThrow('boom');
  });
});
