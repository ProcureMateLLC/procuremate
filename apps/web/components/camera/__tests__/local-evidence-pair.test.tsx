import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalEvidencePair } from '../local-evidence-pair';
import type { CameraEvidencePair, ElectronAPI } from '@/lib/platform';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ error: toastError, success: vi.fn() }),
}));

const jpeg = 'data:image/jpeg;base64,/9j/2Q==';
const ready: CameraEvidencePair = { state: 'ready', pairs: 2, before: jpeg, after: jpeg };
function desktop(read: () => Promise<CameraEvidencePair>) {
  const api = { getCameraEvidence: vi.fn(read) };
  window.electronAPI = api as unknown as ElectronAPI;
  return api;
}
afterEach(() => {
  delete window.electronAPI;
  vi.unstubAllGlobals();
  toastError.mockClear();
});

/** What the card showed before inline pictures: the slots and the facility-computer button. */
function expectFacilityComputerEvidence() {
  expect(screen.getAllByText('Open the saved images on the facility computer.')).toHaveLength(2);
  expect(screen.getByRole('button', { name: 'View before & after (2 spots)' })).toBeEnabled();
  expect(screen.getByText(/stored on the facility computer/)).toBeInTheDocument();
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  expect(screen.queryByText(/Update ProcureMate Desktop/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Loading saved pictures/)).not.toBeInTheDocument();
}

describe('without the Desktop camera:evidence bridge', () => {
  it('keeps the facility-computer pictures in a plain browser, with no request', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<LocalEvidencePair agentId="agent" requestId="event" pairs={2} />);
    expectFacilityComputerEvidence();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the facility-computer pictures in Desktop 1.1.61, and its button still opens them', async () => {
    // 1.1.61's preload: live frames and resets, no getCameraEvidence.
    window.electronAPI = {
      getCameraLiveFrame: vi.fn(),
      onCameraLiveReset: vi.fn(() => () => undefined),
    } as unknown as ElectronAPI;
    const open = vi.fn();
    vi.stubGlobal('open', open);
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, data: { assertion: 'signed.assertion' } }),
        } as Response),
      ),
    );
    const returnTo = '/inventory/review?reviewPage=1#camera-review-result-1';
    render(<LocalEvidencePair agentId="agent" requestId="event" pairs={2} returnTo={returnTo} />);
    expectFacilityComputerEvidence();

    fireEvent.click(screen.getByRole('button', { name: 'View before & after (2 spots)' }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        `http://127.0.0.1:47615/evidence/event#assertion=signed.assertion&returnTo=${encodeURIComponent(returnTo)}`,
        '_blank',
        'noopener',
      ),
    );
    expect(toastError).not.toHaveBeenCalled();
  });

  it('renders the facility-computer view on the server even inside a bridged window', () => {
    const api = desktop(() => Promise.resolve(ready));
    const html = renderToString(<LocalEvidencePair agentId="agent" requestId="event" pairs={2} />);
    expect(html).toContain('Open the saved images on the facility computer.');
    expect(html).not.toContain('<img');
    expect(api.getCameraEvidence).not.toHaveBeenCalled();
  });
});

describe('inline saved camera pictures', () => {
  it('loads every saved pair without view-picker buttons', async () => {
    const api = desktop(() => Promise.resolve(ready));
    render(<LocalEvidencePair agentId="agent" requestId="event" pairs={2} />);
    expect(await screen.findByAltText('Before the camera event, saved view 1')).toHaveAttribute(
      'src',
      jpeg,
    );
    expect(screen.getByAltText('After the camera event, saved view 1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View 2' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Enlarge pictures' })).not.toBeInTheDocument();
    await screen.findByAltText('Before the camera event, saved view 2');
    expect(api.getCameraEvidence).toHaveBeenLastCalledWith('agent', 'event', 1);
  });
  it('offers retry for unavailable pictures without claiming they expired', async () => {
    const api = desktop(() => Promise.resolve({ state: 'unavailable' }));
    render(<LocalEvidencePair agentId="agent" requestId="event" pairs={2} />);
    await screen.findByText(/Could not load pictures/);
    api.getCameraEvidence.mockResolvedValue(ready);
    fireEvent.click(screen.getByRole('button', { name: 'Try loading pictures again' }));
    await screen.findByAltText('Before the camera event, saved view 1');
  });
  it('explains missing or expired pictures', async () => {
    desktop(() => Promise.resolve({ state: 'missing' }));
    render(<LocalEvidencePair agentId="agent" requestId="event" pairs={2} />);
    expect(await screen.findByText(/may have expired or been removed/)).toBeInTheDocument();
  });
  it('does not display a previous event when its request finishes late', async () => {
    let finish!: (value: CameraEvidencePair) => void;
    const api = desktop(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { rerender } = render(<LocalEvidencePair agentId="agent" requestId="old" pairs={2} />);
    api.getCameraEvidence.mockResolvedValue({ state: 'missing' });
    rerender(<LocalEvidencePair agentId="agent" requestId="new" pairs={2} />);
    await screen.findByText(/may have expired or been removed/);
    await act(() => {
      finish(ready);
      return Promise.resolve();
    });
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });
  it('handles a JPEG the browser cannot decode', async () => {
    desktop(() => Promise.resolve(ready));
    render(<LocalEvidencePair agentId="agent" requestId="event" pairs={2} />);
    fireEvent.error(await screen.findByAltText('Before the camera event, saved view 1'));
    await waitFor(() =>
      expect(
        screen.queryByAltText('Before the camera event, saved view 1'),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByText(/could not display/)).toBeInTheDocument();
  });
});

it('enlarges only the clicked picture and restores focus without reading it again', async () => {
  const api = desktop(() => Promise.resolve(ready));
  render(<LocalEvidencePair agentId="agent" requestId="event" pairs={2} />);
  const enlarge = await screen.findByRole('button', { name: 'Enlarge before picture 1' });
  await screen.findByAltText('After the camera event, saved view 2');
  const reads = api.getCameraEvidence.mock.calls.length;
  enlarge.focus();
  fireEvent.click(enlarge);
  expect(await screen.findByRole('dialog')).toBeInTheDocument();
  expect(screen.getByAltText('Before the camera event, enlarged view 1')).toHaveAttribute(
    'src',
    jpeg,
  );
  expect(screen.queryByAltText('After the camera event, enlarged view 1')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await waitFor(() => expect(enlarge).toHaveFocus());
  expect(api.getCameraEvidence).toHaveBeenCalledTimes(reads);
});

it('keeps camera pictures out of analytics capture and session replay, zoom included', async () => {
  desktop(() => Promise.resolve(ready));
  render(<LocalEvidencePair agentId="agent" requestId="event" pairs={2} />);
  const enlarge = await screen.findByRole('button', { name: 'Enlarge before picture 1' });
  expect(screen.getByRole('group', { name: 'Saved before and after pictures' })).toHaveClass(
    'ph-no-capture',
    'sentry-block',
  );
  expect(enlarge).toHaveClass('ph-no-capture', 'sentry-block');
  fireEvent.click(enlarge);
  // The dialog is portaled out of the group, so it must carry the opt-out itself.
  expect(await screen.findByRole('dialog')).toHaveClass('ph-no-capture', 'sentry-block');
});

it('keeps pictures on screen, and an open zoom, across a Desktop reset', async () => {
  let reset: () => void = () => undefined;
  let secondPair: CameraEvidencePair = { state: 'unavailable' };
  const getCameraEvidence = vi.fn((_agent: string, _request: string, index: number) =>
    Promise.resolve(index === 0 ? ready : secondPair),
  );
  window.electronAPI = {
    getCameraEvidence,
    onCameraLiveReset: (callback: () => void) => {
      reset = callback;
      return () => undefined;
    },
  } as unknown as ElectronAPI;
  render(<LocalEvidencePair agentId="agent" requestId="event" pairs={2} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Enlarge before picture 1' }));
  expect(await screen.findByRole('dialog')).toBeInTheDocument();
  await screen.findByText(/Could not load pictures/);
  expect(getCameraEvidence.mock.calls.map((call) => call[2])).toEqual([0, 1]);

  // Desktop resets (the picture gate opened): only the pair not on screen loads again.
  secondPair = ready;
  act(() => reset());
  expect(await screen.findByAltText('Before the camera event, saved view 2')).toBeInTheDocument();
  expect(getCameraEvidence.mock.calls.map((call) => call[2])).toEqual([0, 1, 1]);
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(screen.getByAltText('Before the camera event, enlarged view 1')).toHaveAttribute(
    'src',
    jpeg,
  );
});

it('never drops focus to the page when retrying pictures', async () => {
  let answer: (value: CameraEvidencePair) => void = () => undefined;
  const getCameraEvidence = vi.fn(
    () =>
      new Promise<CameraEvidencePair>((resolve) => {
        answer = resolve;
      }),
  );
  window.electronAPI = { getCameraEvidence } as unknown as ElectronAPI;
  render(<LocalEvidencePair agentId="agent" requestId="event" pairs={1} />);
  const group = screen.getByRole('group', { name: 'Saved before and after pictures' });
  await act(() => {
    answer({ state: 'unavailable' });
    return Promise.resolve();
  });

  // A retry that fails again hands focus back to the button.
  const retry = screen.getByRole('button', { name: 'Try loading pictures again' });
  retry.focus();
  fireEvent.click(retry);
  expect(screen.queryByRole('button', { name: 'Try loading pictures again' })).toBeNull();
  expect(group).toHaveFocus();
  await act(() => {
    answer({ state: 'unavailable' });
    return Promise.resolve();
  });
  expect(screen.getByRole('button', { name: 'Try loading pictures again' })).toHaveFocus();

  // A retry that succeeds leaves focus on the pictures, never on the page.
  fireEvent.click(screen.getByRole('button', { name: 'Try loading pictures again' }));
  await act(() => {
    answer({ state: 'ready', pairs: 1, before: jpeg, after: jpeg });
    return Promise.resolve();
  });
  expect(await screen.findByAltText('Before the camera event, saved view 1')).toBeInTheDocument();
  expect(group).toHaveFocus();
  expect(document.activeElement).not.toBe(document.body);
});
