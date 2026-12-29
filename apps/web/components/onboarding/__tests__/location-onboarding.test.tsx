import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { LocationOnboarding } from '../location-onboarding';
import { FACILITY_TYPES } from '@/lib/onboarding/facility-types';
import { BILLING_PLANS, formatUsd } from '@/lib/billing/pricing';
import type { CameraOffer, OnboardingReading } from '@/lib/camera/setup-access';

const facilityType = FACILITY_TYPES[0]!;
/** The rollout default: a trial camera whose setup is not switched on yet. */
const GATED = { offer: 'ask_support', trialOnly: true, reading: 'on' } as const;

function goToBuildings() {
  render(<LocationOnboarding hasPaymentMethod={false} camera={GATED} />);
  fireEvent.click(screen.getByRole('button', { name: facilityType.label }));
  fireEvent.change(screen.getByLabelText(/business name/i), {
    target: { value: 'Maple Grove' },
  });
  fireEvent.click(screen.getByRole('button', { name: /continue/i }));
  fireEvent.click(screen.getByRole('button', { name: /set up multiple buildings/i }));
}

describe('LocationOnboarding router', () => {
  beforeEach(() => {
    // commit() is never reached by these tests (they stay in the
    // buildings/rooms phases), but stub fetch defensively so a bug that
    // advances further doesn't hit a real network call.
    global.fetch = vi.fn();
  });

  it('preserves a building’s already-selected rooms when it is renamed', () => {
    goToBuildings();

    // Default single "Main building" row — go straight to rooms.
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    const suggestion1 = facilityType.locationSuggestions[0]!;
    const suggestion2 = facilityType.locationSuggestions[1]!;
    fireEvent.click(screen.getByRole('button', { name: suggestion1 }));
    fireEvent.click(screen.getByRole('button', { name: suggestion2 }));

    // Back to buildings, rename it.
    fireEvent.click(screen.getByRole('button', { name: /back/i }));
    fireEvent.change(screen.getByDisplayValue('Maple Grove'), {
      target: { value: 'Warehouse A' },
    });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    // Rooms step now shows the renamed heading with both rooms still
    // selected — Continue is enabled, no "needs at least one room".
    expect(screen.getByRole('heading', { name: 'Warehouse A' })).toBeInTheDocument();
    expect(screen.queryByText(/needs at least one room/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: suggestion1 })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: suggestion2 })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
  });

  it('removing a building discards that building’s rooms and leaves others untouched', () => {
    goToBuildings();

    fireEvent.click(screen.getByRole('button', { name: /add building/i }));
    const nameInputs = screen.getAllByLabelText(/building \d name/i);
    fireEvent.change(nameInputs[1]!, { target: { value: 'Warehouse' } });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    const suggestion = facilityType.locationSuggestions[0]!;
    const suggestionButtons = screen.getAllByRole('button', { name: suggestion });
    expect(suggestionButtons).toHaveLength(2);
    fireEvent.click(suggestionButtons[0]!); // Main building
    fireEvent.click(suggestionButtons[1]!); // Warehouse

    // Back to buildings, remove "Main building" (row 1).
    fireEvent.click(screen.getByRole('button', { name: /back/i }));
    fireEvent.click(screen.getByRole('button', { name: /remove building 1/i }));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    // Only Warehouse remains, and its room survived.
    expect(screen.queryByRole('heading', { name: 'Maple Grove' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Warehouse' })).toBeInTheDocument();
    expect(screen.queryByText(/needs at least one room/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
  });

  it('adding a second building does not disturb the first building’s rooms', () => {
    goToBuildings();

    // Straight to rooms with just "Main building"; select a room for it.
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    const suggestion = facilityType.locationSuggestions[0]!;
    fireEvent.click(screen.getByRole('button', { name: suggestion }));

    // Back to buildings, add a second (still-empty) building.
    fireEvent.click(screen.getByRole('button', { name: /back/i }));
    fireEvent.click(screen.getByRole('button', { name: /add building/i }));
    const nameInputs = screen.getAllByLabelText(/building \d name/i);
    fireEvent.change(nameInputs[1]!, { target: { value: 'Annex' } });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    // Main building's room is intact; the new, roomless Annex is told it gets
    // the neutral default area — a note, not a block (PM-638).
    expect(screen.queryByText(/to maple grove/i)).not.toBeInTheDocument();
    expect(screen.getByText(/we’ll add “main supply area” to annex/i)).toBeInTheDocument();
    // Both buildings render the same suggestion card; the first belongs to
    // the first building (rendered first) and should still be selected.
    expect(screen.getAllByRole('button', { name: suggestion })[0]).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
  });
});

interface SentConfirm {
  buildings: { name: string; rooms: string[] }[];
}

function sentConfirms(): SentConfirm[] {
  const calls = (global.fetch as ReturnType<typeof vi.fn>).mock.calls as [
    RequestInfo | URL,
    RequestInit,
  ][];
  return calls
    .filter(([url]) => hrefOf(url).includes('/api/onboarding/confirm'))
    .map(([, init]) => JSON.parse(init.body as string) as SentConfirm);
}

function startOnboardingAs(typeLabel: RegExp, name: string) {
  render(<LocationOnboarding hasPaymentMethod={false} camera={GATED} />);
  fireEvent.click(screen.getByRole('button', { name: typeLabel }));
  fireEvent.change(screen.getByLabelText(/business name/i), { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: /continue/i }));
}

/**
 * PM-638 acceptance, as far as a component test can carry it: a one-site
 * business finishes in a few taps with no red error, a multi-building nursing
 * home keeps its hierarchy without a room forced into every building, and
 * Back, rename and double-clicks never duplicate or lose anything.
 */
describe('LocationOnboarding — first-run structure (PM-638)', () => {
  beforeEach(() => {
    global.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          ok: true,
          data: {
            organizationId: 'org-1',
            failedBuildings: [],
            createdRooms: [{ id: 'r1', name: 'Dry storage' }],
          },
        }),
      ),
    );
  });

  it('takes a bagel store from type to workspace in one area, with no red error', async () => {
    startOnboardingAs(/restaurant/i, 'Main Street Bagels');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Choose your first stock area')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dry storage' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    await screen.findByText('Workspace created');
    expect(sentConfirms()).toHaveLength(1);
    expect(sentConfirms()[0]!.buildings).toEqual([
      { name: 'Main Street Bagels', rooms: ['Dry storage'] },
    ]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps an area name that was typed but never added', async () => {
    startOnboardingAs(/restaurant/i, 'Main Street Bagels');
    fireEvent.change(
      screen.getByRole('textbox', { name: /add a stock area to main street bagels/i }),
      { target: { value: 'Bagel case' } },
    );
    expect(screen.queryByText(/main area/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    await screen.findByText('Workspace created');
    expect(sentConfirms()[0]!.buildings).toEqual([
      { name: 'Main Street Bagels', rooms: ['Bagel case'] },
    ]);
  });

  it('names the default area before commit and sends it when nothing is picked', async () => {
    startOnboardingAs(/restaurant/i, 'Main Street Bagels');
    expect(screen.getByText(/we’ll add “main area” to main street bagels/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    await screen.findByText('Workspace created');
    expect(sentConfirms()[0]!.buildings).toEqual([
      { name: 'Main Street Bagels', rooms: ['Main area'] },
    ]);
  });

  it('lets a nursing home add a building without picking a room in it', async () => {
    startOnboardingAs(/nursing home/i, 'Maple Grove');
    expect(screen.getByText('Choose your first supply area')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /set up multiple buildings/i }));
    expect(screen.getByText('Set up your buildings')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /add building/i }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Building 2 name'), {
      target: { value: 'North wing' },
    });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    expect(screen.getByText('Choose your supply areas')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Central supply' })[0]!);
    expect(screen.getByText(/we’ll add “main supply area” to north wing/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    await screen.findByText('Workspace created');
    expect(sentConfirms()[0]!.buildings).toEqual([
      { name: 'Maple Grove', rooms: ['Central supply'] },
      { name: 'North wing', rooms: ['Main supply area'] },
    ]);
  });

  it('goes Back from the first area to the business step and keeps the picked area', () => {
    startOnboardingAs(/restaurant/i, 'Main Street Bagels');
    fireEvent.click(screen.getByRole('button', { name: 'Dry storage' }));
    fireEvent.click(screen.getByRole('button', { name: /back/i }));

    expect(screen.getByText('Tell us about your business')).toBeInTheDocument();
    expect(screen.queryByText('Set up your buildings')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByRole('button', { name: 'Dry storage' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('keeps a building name typed in the buildings step after Back to the business step', () => {
    startOnboardingAs(/nursing home/i, 'Maple Grove');
    fireEvent.click(screen.getByRole('button', { name: /set up multiple buildings/i }));
    fireEvent.change(screen.getByLabelText('Building 1 name'), {
      target: { value: 'East campus' },
    });
    fireEvent.click(screen.getByRole('button', { name: /back/i }));
    expect(screen.getByText('Tell us about your business')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByText('Set up your buildings')).toBeInTheDocument();
    expect(screen.getByDisplayValue('East campus')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByRole('heading', { name: 'East campus' })).toBeInTheDocument();
  });

  it('sends one confirm when Continue is double-clicked', async () => {
    startOnboardingAs(/restaurant/i, 'Main Street Bagels');
    const continueButton = screen.getByRole('button', { name: /continue/i });
    fireEvent.click(continueButton);
    fireEvent.click(continueButton);

    await screen.findByText('Workspace created');
    expect(sentConfirms()).toHaveLength(1);
  });
});

/**
 * PM-637 first-run acceptance: the paths a person takes before the one commit.
 * Nothing is written before Continue on the rooms step, so a reload resumes from
 * this tab's draft, and whatever path the person took, exactly one confirm body
 * carries the structure they chose.
 */
describe('LocationOnboarding — resume and structure (PM-637)', () => {
  const DRAFT_KEY = 'pm-onboarding:user-1';

  beforeEach(() => {
    sessionStorage.clear();
    global.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          ok: true,
          data: {
            organizationId: 'org-1',
            failedBuildings: [],
            createdRooms: [{ id: 'r1', name: 'Main supply room' }],
          },
        }),
      ),
    );
  });

  interface ConfirmBody {
    facilityName: string;
    facilityTypeId: string;
    buildings: { name: string; rooms: string[] }[];
  }

  function confirmBodies(): ConfirmBody[] {
    const calls = (global.fetch as ReturnType<typeof vi.fn>).mock.calls as [
      RequestInfo | URL,
      RequestInit,
    ][];
    return calls
      .filter(([url]) => hrefOf(url).includes('/api/onboarding/confirm'))
      .map(([, init]) => JSON.parse(init.body as string) as ConfirmBody);
  }

  it('keeps an unfinished setup in this tab’s draft and restores it after a reload', async () => {
    const first = render(
      <LocationOnboarding hasPaymentMethod={false} camera={GATED} draftKey={DRAFT_KEY} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Restaurant' }));
    fireEvent.change(screen.getByLabelText(/business name/i), {
      target: { value: 'Corner Bagels' },
    });
    await waitFor(() =>
      expect(JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? 'null')).toMatchObject({
        facilityTypeId: 'restaurant',
        facilityName: 'Corner Bagels',
      }),
    );
    expect(global.fetch).not.toHaveBeenCalled();
    first.unmount();

    // A reload: a new mount with the same key resumes where the person was.
    render(<LocationOnboarding hasPaymentMethod={false} camera={GATED} draftKey={DRAFT_KEY} />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Restaurant' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    expect(screen.getByLabelText(/business name/i)).toHaveValue('Corner Bagels');
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Dry storage' }));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    await screen.findByText('Workspace created');
    expect(confirmBodies()).toEqual([
      expect.objectContaining({
        facilityName: 'Corner Bagels',
        facilityTypeId: 'restaurant',
        buildings: [{ name: 'Corner Bagels', rooms: ['Dry storage'] }],
      }),
    ]);
    // Once the workspace exists the draft is gone, so a later visit starts clean.
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  it('commits every building with its rooms in one confirm after "Set up multiple buildings"', async () => {
    render(<LocationOnboarding hasPaymentMethod={false} camera={GATED} />);
    fireEvent.click(screen.getByRole('button', { name: /nursing home/i }));
    fireEvent.change(screen.getByLabelText(/business name/i), {
      target: { value: 'Maple Grove' },
    });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.click(screen.getByRole('button', { name: /set up multiple buildings/i }));
    fireEvent.click(screen.getByRole('button', { name: /add building/i }));
    fireEvent.change(screen.getByLabelText('Building 2 name'), {
      target: { value: 'North Wing' },
    });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    // Several rooms per building are allowed on this path.
    const supply = screen.getAllByRole('button', { name: 'Central supply' });
    const linen = screen.getAllByRole('button', { name: 'Linen closet' });
    fireEvent.click(supply[0]!);
    fireEvent.click(linen[0]!);
    fireEvent.click(supply[1]!);
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    await screen.findByText('Workspace created');
    expect(confirmBodies()).toEqual([
      expect.objectContaining({
        facilityName: 'Maple Grove',
        buildings: [
          { name: 'Maple Grove', rooms: ['Central supply', 'Linen closet'] },
          { name: 'North Wing', rooms: ['Central supply'] },
        ],
      }),
    ]);
  });

  it('keeps one building named after the business when Back leaves the single-site rooms step', async () => {
    render(<LocationOnboarding hasPaymentMethod={false} camera={GATED} />);
    fireEvent.click(screen.getByRole('button', { name: /nursing home/i }));
    fireEvent.change(screen.getByLabelText(/business name/i), {
      target: { value: 'Maple Grove' },
    });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    // The single-site flow never showed the buildings list, so Back returns to
    // the business step (PM-638) and a changed name follows the one building.
    fireEvent.click(screen.getByRole('button', { name: /back/i }));
    expect(screen.getByText('Tell us about your business')).toBeInTheDocument();
    expect(screen.queryByLabelText(/building \d name/i)).toBeNull();
    fireEvent.change(screen.getByLabelText(/business name/i), {
      target: { value: 'Maple Grove Care' },
    });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Central supply' }));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    await screen.findByText('Workspace created');
    expect(confirmBodies()).toEqual([
      expect.objectContaining({
        facilityName: 'Maple Grove Care',
        buildings: [{ name: 'Maple Grove Care', rooms: ['Central supply'] }],
      }),
    ]);
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

// `fetch`'s first argument can be a Request, whose default toString() isn't
// its URL — so plain String(url) risks '[object Request]' silently matching
// nothing. Every call this router makes passes a plain string, but resolve
// URL/Request too so the mock stays honest about the real fetch() signature.
function hrefOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

describe('LocationOnboarding — commit gate', () => {
  beforeEach(() => {
    global.fetch = vi.fn((url: RequestInfo | URL) => {
      const href = hrefOf(url);
      if (href.includes('/api/onboarding/confirm')) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            data: {
              organizationId: 'org-1',
              failedBuildings: [],
              createdRooms: [{ id: 'r1', name: 'Central supply' }],
            },
          }),
        );
      }
      return Promise.resolve(jsonResponse({ ok: true, data: { gaps: [], rooms: [] } }));
    });
  });

  it('does not create anything before the rooms step is confirmed', () => {
    render(<LocationOnboarding hasPaymentMethod={false} camera={GATED} />);
    fireEvent.click(screen.getByRole('button', { name: /nursing home/i }));
    fireEvent.change(screen.getByLabelText(/business name/i), {
      target: { value: 'Maple Grove' },
    });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('commits the buildings and rooms together when leaving the rooms step', async () => {
    render(<LocationOnboarding hasPaymentMethod={false} camera={GATED} />);
    fireEvent.click(screen.getByRole('button', { name: /nursing home/i }));
    fireEvent.change(screen.getByLabelText(/business name/i), {
      target: { value: 'Maple Grove' },
    });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Central supply' }));
    fireEvent.click(screen.getByRole('button', { name: /continue/i })); // rooms → commit

    await waitFor(() => {
      const call = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.find((c) =>
        String(c[0]).includes('/api/onboarding/confirm'),
      );
      expect(call).toBeDefined();
      const body = JSON.parse((call?.[1] as RequestInit)?.body as string);
      expect(body.buildings).toEqual([{ name: 'Maple Grove', rooms: ['Central supply'] }]);
      expect(body.facilityName).toBe('Maple Grove');
    });

    // Bug fix: the confirm response already carries the created rooms — no
    // second, racy `/api/locations` read.
    expect(
      (global.fetch as ReturnType<typeof vi.fn>).mock.calls.some((c) =>
        hrefOf(c[0] as RequestInfo | URL).includes('/api/locations'),
      ),
    ).toBe(false);
  });
});

/**
 * Full phase-machine wiring: identity → first area → [commit] → "Workspace
 * created" → items → back to "Workspace created". The items step's own
 * behavior is covered by step-items.test.tsx; this only proves the router
 * hands it the created rooms and returns to the completion screen on its
 * `onDone`.
 */
describe('LocationOnboarding — full flow after commit', () => {
  beforeEach(() => {
    global.fetch = vi.fn((url: RequestInfo | URL) => {
      const href = hrefOf(url);
      if (href.includes('/api/onboarding/confirm')) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            data: {
              organizationId: 'org-1',
              failedBuildings: ['North Campus'],
              createdRooms: [{ id: 'r1', name: 'Central supply' }],
            },
          }),
        );
      }
      if (href.includes('/api/onboarding/gaps')) {
        return Promise.resolve(jsonResponse({ ok: true, data: { gaps: [] } }));
      }
      if (href.includes('/api/chat/parse')) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            data: { items: [{ name: 'Water', quantity: 2, unit: 'case' }] },
          }),
        );
      }
      if (href.includes('/api/chat/confirm')) {
        return Promise.resolve(jsonResponse({ ok: true, data: {} }));
      }
      return Promise.resolve(jsonResponse({ ok: true, data: {} }));
    });
  });

  it.each([undefined, 'starter', 'pro'] as const)(
    'finishes setup with the selected %s plan available for review',
    async (selectedPlan) => {
      render(
        <LocationOnboarding hasPaymentMethod={false} camera={GATED} selectedPlan={selectedPlan} />,
      );

      // identity → buildings → rooms → commit
      fireEvent.click(screen.getByRole('button', { name: /nursing home/i }));
      fireEvent.change(screen.getByLabelText(/business name/i), {
        target: { value: 'Maple Grove' },
      });
      fireEvent.click(screen.getByRole('button', { name: /continue/i }));
      fireEvent.click(screen.getByRole('button', { name: 'Central supply' }));
      fireEvent.click(screen.getByRole('button', { name: /continue/i }));

      await screen.findByText('Workspace created');
      expect(screen.queryByText(/facility is ready/i)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Add your first products' }));
      await screen.findByText('Central supply');
      fireEvent.click(screen.getByRole('button', { name: /type your items instead/i }));
      fireEvent.change(screen.getByLabelText(/describe your items/i), {
        target: { value: '2 cases of water' },
      });
      fireEvent.click(screen.getByRole('button', { name: /^add items$/i }));
      const save = await screen.findByRole('button', { name: /save 1 item/i });
      expect(save).toBeDisabled();
      fireEvent.click(screen.getByRole('checkbox'));
      fireEvent.click(save);
      await screen.findByText('Workspace created');
      if (selectedPlan) {
        expect(screen.getByRole('link', { name: /Review .* plan/ })).toHaveAttribute(
          'href',
          `/settings?tab=billing&plan=${selectedPlan}`,
        );
        expect(screen.getByText(/review your plan and payment terms/i)).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'View plans' })).not.toBeInTheDocument();
      } else {
        expect(screen.queryByRole('link', { name: 'View plans' })).not.toBeInTheDocument();
      }
      expect(screen.getByRole('link', { name: 'Go to dashboard' })).toHaveAttribute(
        'href',
        '/dashboard',
      );
    },
  );

  it('reports a failed building neutrally, without implying it was never created', async () => {
    render(<LocationOnboarding hasPaymentMethod={false} camera={GATED} />);

    fireEvent.click(screen.getByRole('button', { name: /nursing home/i }));
    fireEvent.change(screen.getByLabelText(/business name/i), {
      target: { value: 'Maple Grove' },
    });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Central supply' }));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    await screen.findByText('Workspace created');
    // A rename failure (or a partial building) leaves the building existing —
    // "couldn't create" would send the operator hunting for something that's
    // actually there. Word it as an action, not a false negative.
    expect(screen.getByText(/couldn't finish setting up: north campus/i)).toBeInTheDocument();
    expect(screen.queryByText(/couldn't create/i)).not.toBeInTheDocument();
  });
});

/**
 * PM-640: the completion step offers the camera exactly as far as the server's
 * camera offer allows, and never a second upgrade card.
 */
describe('LocationOnboarding — completion step', () => {
  beforeEach(() => {
    global.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          ok: true,
          data: {
            organizationId: 'org-1',
            failedBuildings: [],
            createdRooms: [{ id: 'r1', name: 'Central supply' }],
          },
        }),
      ),
    );
  });

  async function complete(
    camera: { offer: CameraOffer; trialOnly: boolean; reading?: OnboardingReading },
    selectedPlan?: 'starter' | 'pro',
  ) {
    render(
      <LocationOnboarding
        hasPaymentMethod={false}
        camera={{ reading: 'on', ...camera }}
        selectedPlan={selectedPlan}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /nursing home/i }));
    fireEvent.change(screen.getByLabelText(/business name/i), {
      target: { value: 'Maple Grove' },
    });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Central supply' }));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    await screen.findByText('Workspace created');
  }

  it('makes "Connect your first camera" the primary action when setup is open', async () => {
    await complete({ offer: 'connect', trialOnly: true });
    const connect = screen.getByRole('link', { name: 'Connect your first camera' });
    expect(connect).toHaveAttribute('href', '/camera/connect');
    expect(connect).toHaveClass('bg-aqua');
    expect(screen.getByRole('link', { name: 'Get ProcureMate Desktop' })).toHaveAttribute(
      'href',
      '/desktop',
    );
    expect(screen.getByRole('button', { name: 'Add your first products' })).not.toHaveClass(
      'bg-aqua',
    );
    expect(screen.getByText(/your trial includes one camera/i)).toBeInTheDocument();
    // A live feed is not product reading: each stage is named on its own.
    for (const stage of [/live feed/i, /watching/i, /product list/i, /reading/i, /counts/i]) {
      expect(screen.getByText(stage, { selector: 'li strong' })).toBeInTheDocument();
    }
    expect(screen.getByText(/not yet checked on your shelf/i)).toBeInTheDocument();
  });

  // The Reading line says what the Cameras page will: with reading off the
  // Helper skips every frame, so nothing reaches Review changes.
  it.each([
    ['on', /not yet checked on your shelf/i],
    [
      'workspace_not_authorized',
      /off until ProcureMate switches it on, after your facility approves sending camera clips to Google Gemini\. Until then the camera shows live video only and nothing reaches Review changes\./,
    ],
    [
      'not_configured',
      /not available yet\. The camera shows live video only and nothing reaches Review changes\./,
    ],
  ] as const)('states the reading line for a %s workspace', async (reading, line) => {
    await complete({ offer: 'connect', trialOnly: true, reading });
    expect(screen.getByText(line)).toBeInTheDocument();
    if (reading !== 'on') {
      expect(screen.queryByText(/not yet checked on your shelf/i)).toBeNull();
    }
    expect(screen.getByText(/your trial includes one camera/i)).toBeInTheDocument();
  });

  it('leaves out the trial sentence for a paid allowance', async () => {
    await complete({ offer: 'connect', trialOnly: false });
    expect(screen.queryByText(/your trial includes/i)).not.toBeInTheDocument();
  });

  it('sends a person outside the rollout to support, who can switch setup on', async () => {
    await complete({ offer: 'ask_support', trialOnly: true });
    expect(screen.getByText(/isn’t switched on for you yet/i)).toBeInTheDocument();
    expect(screen.getByText(/connects your camera with you/i)).toBeInTheDocument();
  });

  it.each([
    ['desktop_pending', /ProcureMate Desktop update that isn’t out yet/i],
    ['desktop_unknown', /couldn’t check just now/i],
  ] as const)('promises %s only what support can do today', async (offer, reason) => {
    await complete({ offer, trialOnly: true });
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.getByText(/tell you when you can connect it/i)).toBeInTheDocument();
    expect(screen.queryByText(/connects? your camera with you/i)).toBeNull();
  });

  it('states no version fact when the Desktop release could not be checked', async () => {
    await complete({ offer: 'desktop_unknown', trialOnly: true });
    expect(screen.queryByText(/isn’t out yet|newer|available to download/i)).toBeNull();
  });

  it.each(['ask_support', 'desktop_pending', 'desktop_unknown'] as const)(
    'gives %s one email action and products as the main step',
    async (offer) => {
      await complete({ offer, trialOnly: true });
      expect(screen.queryByRole('link', { name: /connect your first camera/i })).toBeNull();
      expect(screen.getByRole('link', { name: 'Email ProcureMate' }).getAttribute('href')).toMatch(
        /^mailto:support@procuremateai\.com/,
      );
      expect(screen.getByRole('button', { name: 'Add your first products' })).toHaveClass(
        'bg-aqua',
      );
    },
  );

  it('shows one billing action when a plan was already selected', async () => {
    await complete({ offer: 'plan_required', trialOnly: false }, 'pro');
    const billing = screen
      .getAllByRole('link')
      .filter((link) => link.getAttribute('href')?.startsWith('/settings?tab=billing'));
    expect(billing).toHaveLength(1);
    expect(billing[0]).toHaveAttribute('href', '/settings?tab=billing&plan=pro');
  });

  it('gives a workspace without camera access the plan facts once, not an upgrade card', async () => {
    await complete({ offer: 'plan_required', trialOnly: false });
    const pro = BILLING_PLANS.pro;
    expect(
      screen.getByText(
        `Camera monitoring needs the ${pro.name} plan: ${formatUsd(pro.monthlyUsd)}/month with ${pro.includedCameras} camera included.`,
        { exact: false },
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review plans' })).toHaveAttribute(
      'href',
      '/settings?tab=billing',
    );
    // Home shows the plan card on first load; completion must not repeat it.
    expect(screen.queryByText(/add camera monitoring with pro/i)).toBeNull();
    expect(screen.queryByText(/trial/i)).toBeNull();
    expect(screen.queryByRole('link', { name: /connect your first camera/i })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add your first products' })).toHaveClass('bg-aqua');
  });

  it('says monitoring is paused when more cameras are connected than allowed', async () => {
    await complete({ offer: 'over_allowance', trialOnly: false });
    expect(screen.getByText(/camera monitoring is paused/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review billing' })).toHaveAttribute(
      'href',
      '/settings?tab=billing',
    );
  });
});
