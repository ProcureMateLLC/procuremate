import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EditItemSheet } from '../edit-item-sheet';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ ok: true, data: { id: 'item-1' } }),
  });
  globalThis.fetch = fetchMock as never;
});

function renderSheet(unit: string | null, canonicalUnit: string | null = 'each') {
  return render(
    <EditItemSheet
      itemId="item-1"
      initial={{
        displayName: 'Hand soap',
        category: 'hygiene',
        locationId: 'room-1',
        reorderPoint: 4,
        unit,
        canonicalUnit,
        primaryVendor: '',
        brand: '',
        unitCost: null,
        quantityOnHand: 10,
      }}
      locations={[{ id: 'room-1', name: 'Supply room' }]}
    />,
  );
}

const saveButton = () => screen.getByRole('button', { name: /save changes/i });
const unitButton = (name: string) => screen.getByRole('button', { name });

async function savedBody(): Promise<Record<string, unknown>> {
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
  expect(url).toBe('/api/inventory/item-1');
  expect(init.method).toBe('PATCH');
  return JSON.parse(init.body) as Record<string, unknown>;
}

// The camera's one-tap suggestion survives only when the room's unit is blank or
// matches the product's, so the sheet must never write a unit nobody chose.
describe('<EditItemSheet> counting unit', () => {
  it('offers "each" spelled out instead of "ea"', () => {
    renderSheet('case');

    expect(unitButton('each')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'ea' })).toBeNull();
    expect(unitButton('case')).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows an unset room unit as the product’s unit without choosing it', () => {
    renderSheet(null, 'pack');

    expect(screen.getByText(/Not set for this room/)).toHaveTextContent('pack');
    expect(screen.getByText(/10 pack/)).toBeInTheDocument();
    expect(unitButton('pack')).toHaveAttribute('aria-pressed', 'false');
  });

  it('says "Not set" when neither the room nor the product has a unit', () => {
    renderSheet(null, null);

    expect(screen.getByText('Not set.')).toBeInTheDocument();
  });

  it('leaves an untouched unset unit clean and out of the save', async () => {
    renderSheet(null);

    // Opening the sheet changes nothing, so there is nothing to save.
    expect(saveButton()).toBeDisabled();

    fireEvent.change(screen.getByDisplayValue('Hand soap'), {
      target: { value: 'Foaming hand soap' },
    });
    fireEvent.click(saveButton());

    const body = await savedBody();
    expect(body).toMatchObject({ display_name: 'Foaming hand soap' });
    expect(body).not.toHaveProperty('unit');
  });

  it('sends "each" when the person chooses it', async () => {
    renderSheet(null);

    fireEvent.click(unitButton('each'));
    expect(unitButton('each')).toHaveAttribute('aria-pressed', 'true');
    expect(saveButton()).toBeEnabled();
    fireEvent.click(saveButton());

    expect(await savedBody()).toMatchObject({ unit: 'each' });
  });

  it('keeps a legacy "ea" selectable and round-trips it unchanged', async () => {
    renderSheet('ea');

    expect(unitButton('ea')).toHaveAttribute('aria-pressed', 'true');
    expect(unitButton('each')).toHaveAttribute('aria-pressed', 'false');
    expect(saveButton()).toBeDisabled();

    // Choosing another unit and then "ea" again is back to where it started.
    fireEvent.click(unitButton('case'));
    expect(saveButton()).toBeEnabled();
    fireEvent.click(unitButton('ea'));
    expect(saveButton()).toBeDisabled();

    fireEvent.change(screen.getByDisplayValue('Hand soap'), {
      target: { value: 'Foaming hand soap' },
    });
    fireEvent.click(saveButton());

    expect(await savedBody()).not.toHaveProperty('unit');
  });

  it('sends a changed unit away from a legacy "ea"', async () => {
    renderSheet('ea');

    fireEvent.click(unitButton('each'));
    fireEvent.click(saveButton());

    expect(await savedBody()).toMatchObject({ unit: 'each' });
  });
});

// The camera reads a package word (bag, bottle, box, can, carton, jar, packet or
// each); an item counted in anything else never gets a camera update.
describe('<EditItemSheet> camera unit words', () => {
  const warning = () => screen.queryByText(/camera can’t update/i);
  const recountHint = () => screen.queryByText(/recount on hand/i);

  it('offers the camera’s package words alongside case, pack and lb', () => {
    renderSheet('each');

    for (const word of ['each', 'bag', 'bottle', 'box', 'can', 'carton', 'jar', 'packet']) {
      expect(unitButton(word)).toBeInTheDocument();
    }
    for (const word of ['case', 'pack', 'lb']) {
      expect(unitButton(word)).toBeInTheDocument();
    }
  });

  it('warns when the item is counted in a unit the camera never reports', () => {
    renderSheet('case');

    expect(warning()).toHaveTextContent('case');
    expect(warning()).toHaveTextContent('Switching? Recount it in that unit.');
  });

  it('asks for a recount after switching from case to a package word', () => {
    renderSheet('case');
    expect(recountHint()).toBeNull();

    fireEvent.click(unitButton('bottle'));

    expect(warning()).toBeNull();
    expect(recountHint()).toHaveTextContent(
      'Now the camera can update it. Recount on hand and check the target level in “bottle”.',
    );
  });

  it('asks for a recount when leaving the product’s non-camera unit', () => {
    renderSheet(null, 'pack');

    fireEvent.click(unitButton('box'));

    expect(recountHint()).toHaveTextContent('“box”');
  });

  it('asks for a recount between two camera units with different keys', () => {
    renderSheet('each');

    fireEvent.click(unitButton('bottle'));

    expect(recountHint()).toHaveTextContent(
      'Recount on hand and check the target level in “bottle”.',
    );
    expect(recountHint()).not.toHaveTextContent('Now the camera can update it.');
  });

  it('asks for one recount, not two, when moving to a unit the camera never reads', () => {
    renderSheet('each');

    fireEvent.click(unitButton('case'));

    expect(warning()).toHaveTextContent('case');
    expect(warning()).not.toHaveTextContent('Switching?');
    expect(recountHint()).toHaveTextContent('“case”');
    expect(screen.getAllByText(/recount/i)).toHaveLength(1);
  });

  it.each([
    ['bottle', 'jar'],
    ['ea', 'each'],
  ])('asks for no recount between synonyms (%s to %s)', (from, to) => {
    renderSheet(from);

    fireEvent.click(unitButton(to));

    expect(recountHint()).toBeNull();
  });

  it('asks for no recount when no unit was set before', () => {
    renderSheet(null, null);

    fireEvent.click(unitButton('each'));

    expect(recountHint()).toBeNull();
  });

  it('stays quiet for a unit the camera reads', () => {
    renderSheet('bottle');

    expect(warning()).toBeNull();
  });

  it('follows the person’s choice', () => {
    renderSheet('each');
    expect(warning()).toBeNull();

    fireEvent.click(unitButton('lb'));
    expect(warning()).toHaveTextContent('lb');

    fireEvent.click(unitButton('jar'));
    expect(warning()).toBeNull();
  });

  it('warns about the product’s unit while the room has none', () => {
    renderSheet(null, 'pack');

    expect(warning()).toHaveTextContent('pack');
  });

  it('says nothing about the camera when no unit is set anywhere', () => {
    renderSheet(null, null);

    expect(warning()).toBeNull();
  });
});
