import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { AddItemSheet } from '../add-item-sheet';
import { completeInvoiceSource } from '@/tests/fixtures/invoice-documents';
import { normalizeInvoiceDocument } from '@/lib/invoices/invoice-document';
import { reconcileInvoice } from '@/lib/claude/invoice-reconcile';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
// Stable toast spies so tests can assert on toast.error (e.g. the partial-read
// warning). useToast still returns the same {success, error} shape.
const { toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: toastSuccess, error: toastError }),
}));
vi.mock('@/components/ui/confirm-dialog', () => ({
  useConfirm: () => vi.fn().mockResolvedValue(true),
}));
vi.mock('@/lib/analytics/track', () => ({ track: vi.fn() }));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  toastSuccess.mockReset();
  toastError.mockReset();
  globalThis.fetch = fetchMock as never;
});

function pickPhoto() {
  const input = document.querySelector('input[type="file"]')!;
  const file = new File(['img-bytes'], 'shelf.png', { type: 'image/png' });
  fireEvent.change(input, { target: { files: [file] } });
}

function pickPhotos(names: string[]) {
  const input = document.querySelector('input[type="file"]')!;
  const files = names.map((n) => new File(['img-bytes'], n, { type: 'image/png' }));
  fireEvent.change(input, { target: { files } });
}

const okJson = (data: unknown) => ({ ok: true, json: () => Promise.resolve({ ok: true, data }) });

describe('<AddItemSheet> accessible name compatibility', () => {
  it.each(['photo', 'mate', 'invoice'] as const)(
    'preserves the inventory dialog name in %s mode',
    (mode) => {
      fetchMock.mockResolvedValue(okJson([]));
      render(<AddItemSheet initialMode={mode} />);
      expect(screen.getByRole('dialog', { name: /^Add inventory item$/ })).toBeTruthy();
    },
  );

  it('keeps purchase review separately named', () => {
    fetchMock.mockResolvedValue(okJson([]));
    render(<AddItemSheet canReviewPurchases initialPurchaseReview />);
    expect(screen.getByRole('dialog', { name: /^Review purchase$/ })).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: /^Add inventory item$/ })).toBeNull();
  });
});

describe('<AddItemSheet> versioned invoice review', () => {
  it('shows capture issues and requires missing quantity and unit before explicit stock confirmation', async () => {
    const source = completeInvoiceSource();
    source.lines[0]!.quantity = null;
    source.lines[0]!.unit = null;
    source.completeness.all_lines_visible = false;
    const draft = normalizeInvoiceDocument(source);
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        okJson(
          url === '/api/invoices/extract-v2'
            ? {
                extracted: { ...draft, trust: reconcileInvoice(draft) },
                file_url: null,
                file_path: 'org/fixture/invoice.pdf',
              }
            : { inserted: 1, ids: ['fixture'] },
        ),
      ),
    );
    render(
      <AddItemSheet initialMode="invoice" lockedRoom={{ id: 'room-fixture', name: 'Pantry' }} />,
    );
    const input = document.querySelector('input[type="file"]')!;
    fireEvent.change(input, {
      target: { files: [new File(['fixture'], 'invoice.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(screen.getByRole('button', { name: /upload & extract/i }));
    await waitFor(() =>
      expect(screen.getByText('Document completeness needs review.')).toBeTruthy(),
    );
    expect(screen.getByText(/does not record payment or a verified purchase/)).toBeTruthy();
    const submit = screen.getByRole('button', { name: /add 1 item/i });
    expect(submit.hasAttribute('disabled')).toBe(true);
    expect(screen.getByLabelText('Quantity').getAttribute('value')).toBe('');
    fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '2' } });
    expect(submit.hasAttribute('disabled')).toBe(true);
    expect(screen.getByLabelText('Counting unit').getAttribute('aria-invalid')).toBe('true');
    fireEvent.change(screen.getByLabelText('Counting unit'), { target: { value: 'case' } });
    expect(submit.hasAttribute('disabled')).toBe(false);
    expect(fetchMock.mock.calls.some((c) => c[0] === '/api/chat/confirm')).toBe(false);
    fireEvent.click(submit);
    await waitFor(() =>
      expect(fetchMock.mock.calls.some((c) => c[0] === '/api/chat/confirm')).toBe(true),
    );
    const call = fetchMock.mock.calls.find((c) => c[0] === '/api/chat/confirm')!;
    const body = JSON.parse((call[1] as RequestInit).body as string) as {
      items: Record<string, unknown>[];
    };
    expect(body.items[0]).toMatchObject({ quantity: 2, unit: 'case', unit_cost: null });
    expect(body.items[0]).not.toHaveProperty('invoiceReview');
    expect(body.items[0]).not.toHaveProperty('requiresUnit');
  });
});

describe('<AddItemSheet> photo flow — upload failures are surfaced', () => {
  it('shows an error and re-enables the button when the upload throws (network)', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    render(<AddItemSheet initialMode="photo" />);
    pickPhoto();
    fireEvent.click(screen.getByRole('button', { name: /read photo/i }));

    await waitFor(() => expect(screen.getByText(/check your connection/i)).toBeTruthy());
    // Not stuck on the busy state.
    expect(screen.queryByRole('button', { name: /reading photo/i })).toBeNull();
  });

  it('surfaces the server error message on a non-ok response', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 413,
      json: () => Promise.resolve({ error: { message: 'Image too large (max 8 MB)' } }),
    });
    render(<AddItemSheet initialMode="photo" />);
    pickPhoto();
    fireEvent.click(screen.getByRole('button', { name: /read photo/i }));

    await waitFor(() => expect(screen.getByText(/image too large/i)).toBeTruthy());
  });
});

describe('<AddItemSheet> photo flow — multiple photos', () => {
  it('reads each photo separately and pools the detected rows into one confirm list', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(okJson([]))); // locations, etc.
    fetchMock
      .mockResolvedValueOnce(okJson({ items: [{ name: 'Water', quantity: 2, unit: 'case' }] }))
      .mockResolvedValueOnce(okJson({ items: [{ name: 'Masks', quantity: 5, unit: 'box' }] }));

    render(<AddItemSheet initialMode="photo" />);
    pickPhotos(['a.png', 'b.png']);
    fireEvent.click(screen.getByRole('button', { name: /read 2 photos/i }));

    // Both photos' rows land in the same confirm list…
    await waitFor(() => expect(screen.getByDisplayValue('Water')).toBeTruthy());
    expect(screen.getByDisplayValue('Masks')).toBeTruthy();
    // …and each photo was read with its own parse call (not just the first).
    const photoCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('/api/inventory/photo-parse'),
    );
    expect(photoCalls.length).toBe(2);
  });

  it('keeps the rows from photos that read when one photo fails, and warns', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(okJson([])));
    fetchMock
      .mockResolvedValueOnce(okJson({ items: [{ name: 'Water', quantity: 2, unit: 'case' }] }))
      .mockRejectedValueOnce(new Error('network down'));

    render(<AddItemSheet initialMode="photo" />);
    pickPhotos(['a.png', 'b.png']);
    fireEvent.click(screen.getByRole('button', { name: /read 2 photos/i }));

    // The successful photo's row survives instead of being discarded…
    await waitFor(() => expect(screen.getByDisplayValue('Water')).toBeTruthy());
    // …and the user is told one photo didn't go through.
    expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/1 of 2 photos/i));
  });

  it('keeps the staged photos when the picker is cancelled (empty selection)', () => {
    fetchMock.mockImplementation(() => Promise.resolve(okJson([])));
    render(<AddItemSheet initialMode="photo" />);
    pickPhotos(['a.png']);
    expect(screen.getByText((t) => t.includes('Ready') && t.includes('a.png'))).toBeTruthy();

    // Re-opening and cancelling the picker fires change with no files; the
    // previously staged photo must not be wiped (the old code cleared it).
    const input = document.querySelector('input[type="file"]')!;
    fireEvent.change(input, { target: { files: [] } });

    expect(screen.getByText((t) => t.includes('Ready') && t.includes('a.png'))).toBeTruthy();
    expect(screen.getByRole('button', { name: /read photo/i })).toBeTruthy();
  });
});

describe('<AddItemSheet> describe flow — unified creation (PM-294) + duplicate merge (PM-282)', () => {
  const room = { id: 'r-1', name: 'Pantry' };

  const withRoutes = (parsedItems: unknown[], withDupe = true) =>
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('/api/chat/parse') || url.includes('/api/room-qr/parse')) {
        return Promise.resolve(okJson({ items: parsedItems }));
      }
      if (url.includes('/api/inventory/duplicate-check')) {
        return Promise.resolve(
          okJson({
            candidates: withDupe
              ? [{ itemId: 'i-1', displayName: 'Sunny D', roomName: 'Pantry' }]
              : [],
          }),
        );
      }
      if (url.includes('/adjust')) return Promise.resolve(okJson({ change_id: 'c-1' }));
      if (url.includes('/api/chat/confirm') || url.includes('/api/room-qr/confirm')) {
        return Promise.resolve(okJson({ inserted: 1, ids: ['n-1'] }));
      }
      // /api/locations (LocationPicker) and anything else → empty list.
      return Promise.resolve(okJson([]));
    });

  async function describeAndParse(message: string) {
    fireEvent.change(screen.getByPlaceholderText(/what did you get/i), {
      target: { value: message },
    });
    fireEvent.click(screen.getByRole('button', { name: /add to inventory/i }));
    await waitFor(() => expect(screen.getByPlaceholderText(/item name/i)).toBeTruthy());
  }

  it('offers a fuzzy-duplicate merge on the confirm step and merges the row quantity', async () => {
    withRoutes([{ name: 'Sunnyd', quantity: 2, unit: 'ea' }]);
    render(<AddItemSheet initialMode="mate" lockedRoom={room} />);
    await describeAndParse('2 sunnyd');

    await waitFor(() => expect(screen.getByText('Sunny D')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /^merge$/i }));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/api/inventory/i-1/adjust')).toBe(
        true,
      ),
    );
    const adjustCall = fetchMock.mock.calls.find((c) => String(c[0]).includes('/adjust'));
    expect(JSON.parse((adjustCall![1] as RequestInit).body as string)).toMatchObject({
      delta: 2,
      source: 'manual',
    });
  });

  it('dismisses the merge prompt when "add as a new item" is chosen', async () => {
    withRoutes([{ name: 'Sunnyd', quantity: 2, unit: 'ea' }]);
    render(<AddItemSheet initialMode="mate" lockedRoom={room} />);
    await describeAndParse('2 sunnyd');

    await waitFor(() => expect(screen.getByText('Sunny D')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /add as a new item/i }));

    await waitFor(() => expect(screen.queryByText('Sunny D')).toBeNull());
  });

  it('never calls duplicate-check in guest mode', async () => {
    withRoutes([{ name: 'Sunnyd', quantity: 2, unit: 'ea' }]);
    render(<AddItemSheet initialMode="mate" guestMode lockedRoom={room} />);
    await describeAndParse('2 sunnyd');

    // Give the debounce window a chance to fire, then assert it never hit the endpoint.
    await new Promise((r) => setTimeout(r, 400));
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('duplicate-check'))).toBe(false);
  });

  it('blocks saving until a parsed row with no quantity is filled in (no silent defaults)', async () => {
    withRoutes([{ name: 'Bleach', quantity: null, unit: 'bottle' }], false);
    render(<AddItemSheet initialMode="mate" lockedRoom={room} />);
    await describeAndParse('some bleach');

    const submit = screen.getByRole('button', { name: /add 1 item/i });
    expect(submit.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/fill in the highlighted/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/quantity/i), { target: { value: '6' } });
    await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false));
  });

  it('sends confirm-step details (brand/reorder) through to /api/chat/confirm', async () => {
    withRoutes([{ name: 'Paper towels', quantity: 3, unit: 'pack', brand: 'Bounty' }], false);
    render(<AddItemSheet initialMode="mate" lockedRoom={room} />);
    await describeAndParse('3 packs of Bounty paper towels');

    fireEvent.click(screen.getByRole('button', { name: /^details/i }));
    fireEvent.change(screen.getByPlaceholderText(/e\.g\. 12/i), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: /add 1 item/i }));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/api/chat/confirm'))).toBe(
        true,
      ),
    );
    const confirmCall = fetchMock.mock.calls.find((c) =>
      String(c[0]).includes('/api/chat/confirm'),
    );
    const body = JSON.parse((confirmCall![1] as RequestInit).body as string) as {
      items: Record<string, unknown>[];
    };
    expect(body.items[0]).toMatchObject({
      name: 'Paper towels',
      quantity: 3,
      brand: 'Bounty',
      reorder_point: 5,
    });
  });

  it('no longer offers a "Type it in" mode tile', () => {
    fetchMock.mockImplementation(() => Promise.resolve(okJson([])));
    render(<AddItemSheet />);
    expect(screen.queryByText(/type it in/i)).toBeNull();
  });
});

describe('<AddItemSheet> guest mode — a way back', () => {
  const room = { id: 'r-1', name: 'Break Room' };

  it('shows a named back control that walks back to the room menu', () => {
    fetchMock.mockImplementation(() => Promise.resolve(okJson([])));
    const onBack = vi.fn();
    render(<AddItemSheet guestMode lockedRoom={room} onBack={onBack} />);

    fireEvent.click(screen.getByRole('button', { name: /break room/i }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('wires the otherwise-dead guest Cancel to go back too', () => {
    fetchMock.mockImplementation(() => Promise.resolve(okJson([])));
    const onBack = vi.fn();
    render(<AddItemSheet guestMode lockedRoom={room} onBack={onBack} />);

    // Footer Cancel only enables once there's something to cancel (a staged photo);
    // in guest mode it then goes back instead of doing nothing.
    pickPhoto();
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('never shows the guest back control in the authed sheet', () => {
    fetchMock.mockImplementation(() => Promise.resolve(okJson([])));
    render(<AddItemSheet lockedRoom={room} />);

    expect(screen.queryByRole('button', { name: /break room/i })).toBeNull();
  });
});

describe('<AddItemSheet> describe flow — voice dictation (PM-231)', () => {
  // Fake browser SpeechRecognition: capture the instance so tests can drive
  // onresult/onerror the way Chrome does.
  let lastRec: {
    start: () => void;
    stop: () => void;
    onresult: ((e: { results: ArrayLike<{ 0: { transcript: string } }> }) => void) | null;
    onend: (() => void) | null;
    onerror: ((e: { error?: string }) => void) | null;
  } | null;

  beforeEach(() => {
    lastRec = null;
    // Constructor function returning the instance object, so the test can grab
    // the recognizer the component wired up without aliasing `this`.
    function FakeRecognition(): NonNullable<typeof lastRec> {
      const rec = {
        lang: '',
        interimResults: false,
        continuous: false,
        onresult: null,
        onend: null,
        onerror: null,
        start: vi.fn(),
        stop: vi.fn(),
      };
      lastRec = rec;
      return rec;
    }
    (window as never as { SpeechRecognition?: unknown }).SpeechRecognition = FakeRecognition;
    fetchMock.mockImplementation(() => Promise.resolve(okJson([])));
  });

  afterEach(() => {
    delete (window as never as { SpeechRecognition?: unknown }).SpeechRecognition;
  });

  it('appends the recognized transcript to the message field', () => {
    render(<AddItemSheet initialMode="mate" />);
    fireEvent.click(screen.getByRole('button', { name: /dictate with your voice/i }));
    act(() => {
      lastRec!.onresult!({ results: [{ 0: { transcript: '4 cases of water' } }] });
      lastRec!.onend!();
    });

    expect(screen.getByDisplayValue('4 cases of water')).toBeTruthy();
  });

  it('surfaces a mic-blocked message when recognition errors instead of failing silently', () => {
    render(<AddItemSheet initialMode="mate" />);
    fireEvent.click(screen.getByRole('button', { name: /dictate with your voice/i }));
    act(() => lastRec!.onerror!({ error: 'not-allowed' }));

    expect(screen.getByText(/microphone/i)).toBeTruthy();
    // Not stuck on the listening state.
    expect(screen.getByRole('button', { name: /dictate with your voice/i })).toBeTruthy();
  });

  it('clears a previous voice error when dictation is retried', () => {
    render(<AddItemSheet initialMode="mate" />);
    fireEvent.click(screen.getByRole('button', { name: /dictate with your voice/i }));
    act(() => lastRec!.onerror!({ error: 'network' }));
    expect(screen.getByText(/voice capture/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /dictate with your voice/i }));
    expect(screen.queryByText(/voice capture/i)).toBeNull();
  });
});
