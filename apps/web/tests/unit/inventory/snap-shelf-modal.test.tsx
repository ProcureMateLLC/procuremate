import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SnapShelfModal, toDetected } from '@/components/inventory/snap-shelf-modal';

// Pre-upload blur nudge (PM-420): mock only the canvas measurement — the
// threshold logic (isLikelyBlurry) stays real. The arrow reads the variable at
// CALL time, so per-test assignment works despite vi.mock hoisting, and
// vi.resetAllMocks can't clear it (it isn't a vi.fn).
let mockSharpness: number | null = null;
vi.mock('@/lib/images/sharpness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/images/sharpness')>();
  return { ...actual, measureFileSharpness: () => Promise.resolve(mockSharpness) };
});

describe('toDetected — scan item → review row', () => {
  it('adopts the catalog name on an exact CODE match (save matches by name)', () => {
    const d = toDetected({
      product_name: 'coke 12 pk',
      quantity: 2,
      suggestion: { id: 'i1', name: 'Coca-Cola 12 Pack', score: 1, via: 'code' },
    });
    expect(d.name).toBe('Coca-Cola 12 Pack');
  });
  it('keeps the detected name on a fuzzy NAME match (not authoritative)', () => {
    const d = toDetected({
      name: 'coke twelve pack',
      quantity: 1,
      suggestion: { id: 'i1', name: 'Coca-Cola 12 Pack', score: 0.6, via: 'name' },
    });
    expect(d.name).toBe('coke twelve pack');
  });
  it('defaults unit/codes and maps count_confidence (?? null)', () => {
    expect(
      toDetected({ product_name: 'Rice', quantity: 3, count_confidence: 'low' }),
    ).toMatchObject({ name: 'Rice', unit: 'each', codes: [], count_confidence: 'low' });
    expect(toDetected({ product_name: 'Rice', quantity: 3 }).count_confidence).toBeNull();
  });

  it('carries count_source through (?? null)', () => {
    expect(
      toDetected({ product_name: 'Rice', quantity: 3, count_source: 'detector_confirmed' })
        .count_source,
    ).toBe('detector_confirmed');
    expect(toDetected({ product_name: 'Rice', quantity: 3 }).count_source).toBeNull();
  });
});

global.fetch = vi.fn();

// The scan flow now requires a location (§7); the review stage's LocationPicker
// fetches /api/locations. Route fetches by URL so tests can ignore call order:
// /api/locations always resolves to a single location (which the picker
// auto-selects), and per-test handlers cover photo-scan / bulk-insert.
function routeFetch(handlers: Record<string, () => unknown>) {
  (fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
    if (url === '/api/locations') {
      return Promise.resolve({
        ok: true,
        json: async () => ({ ok: true, data: [{ id: 'loc-1', name: 'Main supply room' }] }),
      });
    }
    const handler = handlers[url];
    return Promise.resolve(handler ? handler() : { ok: false, json: async () => ({ ok: false }) });
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  // "Couldn't measure" — the fail-open default, so every pre-existing flow
  // test runs exactly as before the nudge existed.
  mockSharpness = null;
});

describe('SnapShelfModal', () => {
  it('renders Upload and Take photo options', () => {
    render(<SnapShelfModal open onClose={() => {}} />);
    expect(screen.getByText(/upload picture/i)).toBeInTheDocument();
    expect(screen.getByText(/take a photo/i)).toBeInTheDocument();
  });

  it('parses uploaded image and shows detected items', async () => {
    routeFetch({
      '/api/inventory/photo-scan': () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: { items: [{ name: 'Canned beans', quantity: 12, unit: 'cans' }] },
        }),
      }),
    });
    render(<SnapShelfModal open onClose={() => {}} />);
    const file = new File(['x'], 'shelf.png', { type: 'image/png' });
    const input = screen.getByLabelText(/upload pictures/i) as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByDisplayValue(/canned beans/i)).toBeInTheDocument());
    expect(screen.getByDisplayValue('12')).toBeInTheDocument();
  });

  it('surfaces a failed photo read without making a second paid request', async () => {
    routeFetch({
      '/api/inventory/photo-scan': () => ({
        ok: false,
        status: 503,
        json: async () => ({ ok: false, error: { message: 'Image reading is unavailable.' } }),
      }),
    });
    render(<SnapShelfModal open onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText(/upload pictures/i), {
      target: { files: [new File(['x'], 'shelf.png', { type: 'image/png' })] },
    });
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Image reading is unavailable.'),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('/api/inventory/photo-scan', expect.anything());
  });

  it('shows "Count verified" only for detector-confirmed counts', async () => {
    routeFetch({
      '/api/inventory/photo-scan': () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: {
            items: [
              {
                name: 'Nitrile Gloves',
                quantity: 5,
                unit: 'boxes',
                count_confidence: 'high',
                count_source: 'detector_confirmed',
              },
              { name: 'Paper Towels', quantity: 2, unit: 'rolls' },
            ],
          },
        }),
      }),
    });
    render(<SnapShelfModal open onClose={() => {}} />);
    const file = new File(['x'], 'shelf.png', { type: 'image/png' });
    const input = screen.getByLabelText(/upload pictures/i) as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByDisplayValue(/nitrile gloves/i)).toBeInTheDocument());
    // Exactly one verified tag: the detector-confirmed row, not the plain row.
    expect(screen.getAllByText(/count verified/i)).toHaveLength(1);
  });

  it('parses MULTIPLE uploaded images via /api/inventory/batch-scan', async () => {
    routeFetch({
      '/api/inventory/batch-scan': () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: {
            items: [
              { product_name: 'Poland Spring Water', quantity: 1, unit_name: 'bottle' },
              { product_name: 'Coke', quantity: 2, unit_name: 'can' },
            ],
          },
        }),
      }),
    });
    render(<SnapShelfModal open onClose={() => {}} />);
    const f1 = new File(['a'], 'a.png', { type: 'image/png' });
    const f2 = new File(['b'], 'b.png', { type: 'image/png' });
    fireEvent.change(screen.getByLabelText(/upload pictures/i), { target: { files: [f1, f2] } });
    // Several photos → the same-shelf question comes first (PM-421).
    fireEvent.click(
      screen.getByRole('button', { name: /different shelves — count each photo separately/i }),
    );
    await waitFor(() =>
      expect(screen.getByDisplayValue(/poland spring water/i)).toBeInTheDocument(),
    );
    expect(screen.getByDisplayValue(/coke/i)).toBeInTheDocument();
    expect(screen.queryByText(/combined from/i)).not.toBeInTheDocument();
    // The batch endpoint was the one called (not per-image photo-scan).
    expect(fetch).toHaveBeenCalledWith(
      '/api/inventory/batch-scan',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('does not reread a failed batch through individual image routes', async () => {
    routeFetch({
      '/api/inventory/batch-scan': () => ({
        ok: false,
        status: 503,
        json: async () => ({ ok: false, error: { message: 'Image reading is unavailable.' } }),
      }),
    });
    const files = [
      new File(['a'], 'a.png', { type: 'image/png' }),
      new File(['b'], 'b.png', { type: 'image/png' }),
    ];
    render(<SnapShelfModal open onClose={() => {}} initialFiles={files} />);
    fireEvent.click(screen.getByRole('button', { name: /same shelf — combine into one count/i }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Image reading is unavailable.'),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('/api/inventory/batch-scan', expect.anything());
  });

  it('retains successful groups and names incomplete coverage without rereading any photo', async () => {
    let group = 0;
    routeFetch({
      '/api/inventory/batch-scan': () => {
        group += 1;
        return group === 1
          ? {
              ok: true,
              json: async () => ({ ok: true, data: { items: [{ name: 'Gloves', quantity: 4 }] } }),
            }
          : {
              ok: false,
              status: 503,
              json: async () => ({
                ok: false,
                error: { message: 'Image reading is unavailable.' },
              }),
            };
      },
    });
    // Each encoded image fits, but the pair exceeds the real request budget.
    const files = ['a.png', 'b.png'].map(
      (name) => new File([new Uint8Array(2 * 1024 * 1024)], name, { type: 'image/png' }),
    );
    render(<SnapShelfModal open onClose={() => {}} initialFiles={files} />);
    fireEvent.click(screen.getByRole('button', { name: /same shelf — combine into one count/i }));
    await waitFor(() => expect(screen.getByDisplayValue('Gloves')).toBeInTheDocument(), {
      timeout: 10_000,
    });
    expect(screen.getByLabelText('Item 1 quantity')).toHaveValue(4);
    expect(screen.getByText(/read 1 of 2 photos/i)).toHaveTextContent(
      'some shelves may be missing',
    );
    expect(screen.queryByText(/combined from 2 photos/i)).not.toBeInTheDocument();
    expect(group).toBe(2);
    expect(fetch).not.toHaveBeenCalledWith('/api/inventory/photo-scan', expect.anything());
    expect(fetch).not.toHaveBeenCalledWith('/api/inventory/photo-parse', expect.anything());
  });

  it('chooses the photo transport for oversized images before sending a batch', async () => {
    routeFetch({
      '/api/inventory/batch-scan': () => ({
        ok: true,
        json: async () => ({ ok: true, data: { items: [{ name: 'Gloves', quantity: 2 }] } }),
      }),
      '/api/inventory/photo-scan': () => ({
        ok: true,
        json: async () => ({ ok: true, data: { items: [{ name: 'Masks', quantity: 6 }] } }),
      }),
    });
    const small = new File(['small'], 'small.png', { type: 'image/png' });
    // 3 MiB becomes 4 MiB in base64, too large for the batch JSON budget;
    // multipart still fits and larger originals use the existing Storage seam.
    const large = new File([new Uint8Array(3 * 1024 * 1024)], 'large.png', { type: 'image/png' });
    render(<SnapShelfModal open onClose={() => {}} initialFiles={[small, large]} />);
    fireEvent.click(
      screen.getByRole('button', { name: /different shelves — count each photo separately/i }),
    );
    await waitFor(() => expect(screen.getByDisplayValue('Masks')).toBeInTheDocument());
    expect(screen.getByDisplayValue('Gloves')).toBeInTheDocument();
    const requests = (fetch as ReturnType<typeof vi.fn>).mock.calls;
    const batches = requests.filter(([url]) => url === '/api/inventory/batch-scan');
    const photos = requests.filter(([url]) => url === '/api/inventory/photo-scan');
    expect(batches).toHaveLength(1);
    expect(JSON.parse((batches[0]![1] as RequestInit).body as string)).toMatchObject({
      images: [{ image_base64: btoa('small'), mime: 'image/png' }],
    });
    expect(photos).toHaveLength(1);
    expect(((photos[0]![1] as RequestInit).body as FormData).get('file')).toBe(large);
    expect(screen.queryByText(/could not be read/i)).not.toBeInTheDocument();
  });

  it('accepts a successful empty scan without paying for another reading', async () => {
    routeFetch({
      '/api/inventory/batch-scan': () => ({
        ok: true,
        json: async () => ({ ok: true, data: { items: [] } }),
      }),
    });
    const files = [
      new File(['a'], 'a.png', { type: 'image/png' }),
      new File(['b'], 'b.png', { type: 'image/png' }),
    ];
    render(<SnapShelfModal open onClose={() => {}} initialFiles={files} />);
    fireEvent.click(
      screen.getByRole('button', { name: /different shelves — count each photo separately/i }),
    );
    await waitFor(() => expect(screen.getByText(/detected 0 items/i)).toBeInTheDocument());
    expect(fetch).not.toHaveBeenCalledWith('/api/inventory/photo-scan', expect.anything());
    expect(fetch).not.toHaveBeenCalledWith('/api/inventory/photo-parse', expect.anything());
    expect(screen.queryByText(/could not be read/i)).not.toBeInTheDocument();
  });

  it('asks the same-shelf question before reading several photos (PM-421)', () => {
    routeFetch({});
    render(<SnapShelfModal open onClose={() => {}} />);
    const files = [
      new File(['a'], 'a.png', { type: 'image/png' }),
      new File(['b'], 'b.png', { type: 'image/png' }),
    ];
    fireEvent.change(screen.getByLabelText(/upload pictures/i), { target: { files } });
    expect(screen.getByText(/are they all of the/i)).toBeInTheDocument();
    // Nothing is read until the choice is made — a wrong default would
    // silently miscount, so there is no default.
    expect(fetch).not.toHaveBeenCalled();
  });

  it('merges duplicates and says so when the photos are the same shelf (PM-421)', async () => {
    routeFetch({
      '/api/inventory/batch-scan': () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: {
            items: [
              { product_name: 'Gauze Pads', quantity: 3, count_confidence: 'high' },
              { product_name: 'Gauze Pads', quantity: 7, count_confidence: 'high' },
            ],
          },
        }),
      }),
    });
    render(<SnapShelfModal open onClose={() => {}} />);
    const files = [
      new File(['a'], 'a.png', { type: 'image/png' }),
      new File(['b'], 'b.png', { type: 'image/png' }),
    ];
    fireEvent.change(screen.getByLabelText(/upload pictures/i), { target: { files } });
    fireEvent.click(screen.getByRole('button', { name: /same shelf — combine into one count/i }));

    await waitFor(() => expect(screen.getByText(/detected 1 item\b/i)).toBeInTheDocument());
    // The highest count wins — summing would double-count the shelf — and the
    // result says what it did rather than quietly returning a number.
    expect(screen.getByLabelText('Item 1 quantity')).toHaveValue(7);
    expect(screen.getByText(/combined from 2 photos/i)).toBeInTheDocument();
  });

  // Snapping 30 shelf photos and having 18 dropped without a word is the worst
  // version of this: the counts look complete and aren't.
  it('says so when more photos are picked than it will read', async () => {
    routeFetch({
      '/api/inventory/batch-scan': () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: { items: [{ product_name: 'Gloves', quantity: 4, unit_name: 'box' }] },
        }),
      }),
    });
    render(<SnapShelfModal open onClose={() => {}} />);
    const files = Array.from(
      { length: 15 },
      (_, i) => new File(['x'], `shelf-${i}.png`, { type: 'image/png' }),
    );
    fireEvent.change(screen.getByLabelText(/upload pictures/i), { target: { files } });
    fireEvent.click(
      screen.getByRole('button', { name: /different shelves — count each photo separately/i }),
    );

    await waitFor(() => expect(screen.getByDisplayValue(/gloves/i)).toBeInTheDocument());
    // Names the split so they know exactly how many to re-snap.
    expect(screen.getByText(/first 12/i)).toBeInTheDocument();
    expect(screen.getByText(/3/)).toBeInTheDocument();
  });

  it('stays quiet when every picked photo is read', async () => {
    routeFetch({
      '/api/inventory/batch-scan': () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: { items: [{ product_name: 'Gloves', quantity: 4, unit_name: 'box' }] },
        }),
      }),
    });
    render(<SnapShelfModal open onClose={() => {}} />);
    const files = [
      new File(['a'], 'a.png', { type: 'image/png' }),
      new File(['b'], 'b.png', { type: 'image/png' }),
    ];
    fireEvent.change(screen.getByLabelText(/upload pictures/i), { target: { files } });
    fireEvent.click(
      screen.getByRole('button', { name: /different shelves — count each photo separately/i }),
    );

    await waitFor(() => expect(screen.getByDisplayValue(/gloves/i)).toBeInTheDocument());
    expect(screen.queryByText(/first 12/i)).not.toBeInTheDocument();
  });

  it('batch-scans several handed-in initialFiles (room page multi-select)', async () => {
    routeFetch({
      '/api/inventory/batch-scan': () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: {
            items: [
              { product_name: 'Gloves', quantity: 4, unit_name: 'box' },
              { product_name: 'Flat sheets', quantity: 9, unit_name: 'each' },
            ],
          },
        }),
      }),
    });
    const f1 = new File(['a'], 'a.png', { type: 'image/png' });
    const f2 = new File(['b'], 'b.png', { type: 'image/png' });
    render(<SnapShelfModal open onClose={() => {}} initialFiles={[f1, f2]} />);
    // Handed-in photos land on the same-shelf question too.
    fireEvent.click(
      screen.getByRole('button', { name: /different shelves — count each photo separately/i }),
    );
    await waitFor(() => expect(screen.getByDisplayValue(/gloves/i)).toBeInTheDocument());
    expect(screen.getByDisplayValue(/flat sheets/i)).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(
      '/api/inventory/batch-scan',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('parses a single handed-in initialFile without the batch endpoint', async () => {
    routeFetch({
      '/api/inventory/photo-scan': () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: { items: [{ name: 'Mountain Dew', quantity: 3, unit: 'each' }] },
        }),
      }),
    });
    const file = new File(['x'], 'shelf.png', { type: 'image/png' });
    render(<SnapShelfModal open onClose={() => {}} initialFiles={[file]} />);
    await waitFor(() => expect(screen.getByDisplayValue(/mountain dew/i)).toBeInTheDocument());
    expect(fetch).not.toHaveBeenCalledWith('/api/inventory/batch-scan', expect.anything());
  });

  it('commits items via /api/inventory/bulk-insert on Add to inventory', async () => {
    routeFetch({
      '/api/inventory/photo-scan': () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: { items: [{ name: 'Rice', quantity: 5, unit: 'bags' }] },
        }),
      }),
      '/api/inventory/bulk-insert': () => ({
        ok: true,
        json: async () => ({ ok: true, data: { inserted: 1 } }),
      }),
    });
    render(<SnapShelfModal open onClose={() => {}} />);
    const file = new File(['x'], 'shelf.png', { type: 'image/png' });
    fireEvent.change(screen.getByLabelText(/upload pictures/i), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByDisplayValue(/rice/i)).toBeInTheDocument());
    // Location auto-selects (single location) — wait for the button to enable.
    const addBtn = screen.getByRole('button', { name: /add to inventory/i });
    await waitFor(() => expect(addBtn).toBeEnabled());
    fireEvent.click(addBtn);
    await waitFor(() =>
      expect(fetch).toHaveBeenLastCalledWith(
        '/api/inventory/bulk-insert',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
  });
});

describe('SnapShelfModal — pre-upload blur nudge (PM-420)', () => {
  const blurryFile = () => new File(['x'], 'blurry.png', { type: 'image/png' });

  it('shows capture guidance at the moment of capture, not in a sheet elsewhere', () => {
    routeFetch({});
    render(<SnapShelfModal open onClose={() => {}} />);
    expect(screen.getByText(/hold the camera square to it/i)).toBeInTheDocument();
  });

  it('parks an obviously blurry photo BEFORE anything is uploaded', async () => {
    mockSharpness = 0;
    routeFetch({});
    render(<SnapShelfModal open onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText(/upload pictures/i), {
      target: { files: [blurryFile()] },
    });

    await waitFor(() =>
      expect(screen.getByText(/that photo looks too blurry to read/i)).toBeInTheDocument(),
    );
    // The whole point: no upload, no paid inference, for a photo that cannot
    // produce a good answer.
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /retake the photo/i })).toBeInTheDocument();
  });

  it('lets the user retake — back to the chooser, nothing sent', async () => {
    mockSharpness = 0;
    routeFetch({});
    render(<SnapShelfModal open onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText(/upload pictures/i), {
      target: { files: [blurryFile()] },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: /retake/i })).toBeVisible());

    fireEvent.click(screen.getByRole('button', { name: /retake the photo/i }));
    expect(screen.getByText(/upload picture/i)).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('is a nudge, not a gate: Scan anyway proceeds with the same photo', async () => {
    mockSharpness = 0;
    routeFetch({
      '/api/inventory/photo-scan': () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: { items: [{ name: 'Midwest Burs', quantity: 4, unit: 'each' }] },
        }),
      }),
    });
    render(<SnapShelfModal open onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText(/upload pictures/i), {
      target: { files: [blurryFile()] },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: /scan anyway/i })).toBeVisible());

    fireEvent.click(screen.getByRole('button', { name: /scan anyway/i }));
    await waitFor(() => expect(screen.getByDisplayValue(/midwest burs/i)).toBeInTheDocument());
  });

  it('does not interrupt a sharp photo', async () => {
    mockSharpness = 1;
    routeFetch({
      '/api/inventory/photo-scan': () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: { items: [{ name: 'Gauze', quantity: 2, unit: 'boxes' }] },
        }),
      }),
    });
    render(<SnapShelfModal open onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText(/upload pictures/i), {
      target: { files: [blurryFile()] },
    });
    await waitFor(() => expect(screen.getByDisplayValue(/gauze/i)).toBeInTheDocument());
    expect(screen.queryByText(/too blurry/i)).not.toBeInTheDocument();
  });

  it('counts the blurry photos in a batch and resumes with the grouping answer', async () => {
    mockSharpness = 0;
    routeFetch({
      '/api/inventory/batch-scan': () => ({
        ok: true,
        json: async () => ({
          ok: true,
          data: { items: [{ product_name: 'Water', quantity: 6, unit_name: 'bottle' }] },
        }),
      }),
    });
    render(<SnapShelfModal open onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText(/upload pictures/i), {
      target: { files: [blurryFile(), blurryFile()] },
    });
    // Grouping question still comes first (PM-421) — the nudge sits after it
    // so the answer is carried through "Scan anyway".
    fireEvent.click(screen.getByRole('button', { name: /same shelf — combine into one count/i }));
    await waitFor(() =>
      expect(screen.getByText(/2 of 2 photos look too blurry/i)).toBeInTheDocument(),
    );
    expect(fetch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /scan anyway/i }));
    await waitFor(() => expect(screen.getByDisplayValue(/water/i)).toBeInTheDocument());
    expect(fetch).toHaveBeenCalledWith(
      '/api/inventory/batch-scan',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});
