import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { CameraHubModel } from '@/lib/cameras/camera-hub';
import { CameraStatusList } from '../camera-status-list';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: () => Promise.resolve() }),
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }));
// The menu's own item opens the move form; only that is needed here.
vi.mock('../camera-actions-menu', () => ({
  CameraActionsMenu: ({
    camera,
    onChangeRoom,
  }: {
    camera: { label: string };
    onChangeRoom: () => void;
  }) => (
    <button type="button" onClick={onChangeRoom}>
      Move {camera.label}
    </button>
  ),
}));
vi.mock('../helper-recheck-button', () => ({ HelperRecheckButton: () => null }));

const PANTRY = { id: '22222222-2222-4222-8222-222222222222', name: 'Pantry' };
const OFFICE = { id: '33333333-3333-4333-8333-333333333333', name: 'Office' };
const STORE = { id: '44444444-4444-4444-8444-444444444444', name: 'Store' };

function camera(
  id: string,
  label: string,
  room: { id: string; name: string } | null,
  overrides: Partial<CameraHubModel['cameras'][number]> = {},
) {
  return {
    id,
    label,
    identity: null,
    connectionType: 'rtsp',
    state: 'monitoring',
    pill: { label: 'Watching', tone: 'is-pos', showsLastEvent: false },
    room,
    lastSeenAt: null,
    latestInferenceAt: null,
    pendingReviewCount: 0,
    unrecognizedCount: 0,
    lastError: null,
    nextAction: null,
    rediscoverable: false,
    dismissible: false,
    ...overrides,
  } as CameraHubModel['cameras'][number];
}

beforeEach(() => {
  globalThis.fetch = vi.fn().mockResolvedValue({ ok: true }) as never;
});

describe('CameraStatusList — Move room (one network camera per room until PM-554)', () => {
  it('offers only rooms without a network camera; a paused one still occupies its room', () => {
    render(
      <CameraStatusList
        cameras={[
          camera('11111111-1111-4111-8111-111111111111', 'Pantry camera', PANTRY),
          camera('55555555-5555-4555-8555-555555555555', 'Office camera', OFFICE, {
            state: 'paused',
          }),
          // A retired browser camera watches nothing and leaves its room free.
          camera('66666666-6666-4666-8666-666666666666', 'Old webcam', STORE, {
            connectionType: 'webcam',
            state: 'paused',
          }),
        ]}
        assignableRooms={[PANTRY, OFFICE, STORE]}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Move Pantry camera' }));

    const select = screen.getByRole('combobox', { name: 'Room for Pantry camera' });
    expect(screen.getByRole('option', { name: 'Office (has a camera)' })).toBeDisabled();
    expect(screen.getByRole('option', { name: 'Store' })).toBeEnabled();
    expect(select).toHaveValue(STORE.id);
    expect(screen.getByRole('button', { name: 'Move' })).toBeEnabled();
  });

  it('says what to do when every other room already has a camera', () => {
    render(
      <CameraStatusList
        cameras={[
          camera('11111111-1111-4111-8111-111111111111', 'Pantry camera', PANTRY),
          camera('55555555-5555-4555-8555-555555555555', 'Office camera', OFFICE),
        ]}
        assignableRooms={[PANTRY, OFFICE]}
        canManage
        helperLastHeartbeatAt={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Move Pantry camera' }));

    expect(screen.getByRole('button', { name: 'Move' })).toBeDisabled();
    expect(
      screen.getByText(
        'Every other room already has a camera. Remove one, or replace it from camera setup.',
      ),
    ).toBeInTheDocument();
  });
});
