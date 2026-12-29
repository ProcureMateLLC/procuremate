import { beforeEach, describe, expect, it, vi } from 'vitest';

const { auditMock, listMock, removeMock, warnMock, fromMock } = vi.hoisted(() => ({
  auditMock: vi.fn(),
  listMock: vi.fn(),
  removeMock: vi.fn(),
  warnMock: vi.fn(),
  fromMock: vi.fn(),
}));

vi.mock('@/lib/audit/log', () => ({ audit: auditMock }));
vi.mock('@/lib/logger', () => ({ logger: { warn: warnMock, error: vi.fn() } }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ storage: { from: fromMock } }),
}));

import { CameraDeleteError, deleteCamera } from '../delete-camera';

const CAMERA = '11111111-1111-4111-8111-111111111111';

const session = {
  userId: 'manager-1',
  email: 'manager@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'manager',
} as Parameters<typeof deleteCamera>[1];

function makeSb(rpc: { data: unknown; error: { message: string } | null }) {
  const calls: { name: string; args: unknown }[] = [];
  const sb = {
    rpc: vi.fn((name: string, args: unknown) => {
      calls.push({ name, args });
      return Promise.resolve(rpc);
    }),
  };
  return { sb: sb as unknown as Parameters<typeof deleteCamera>[0], calls };
}

const DELETED = { data: { disposition: 'deleted' }, error: null };

/** One listing page: `count` objects, numbered from `from` so pages don't overlap. */
function objects(count: number, from: number): { name: string }[] {
  return Array.from({ length: count }, (_, index) => ({ name: `frame-${from + index}.jpg` }));
}

beforeEach(() => {
  vi.clearAllMocks();
  auditMock.mockResolvedValue(undefined);
  listMock.mockResolvedValue({ data: [], error: null });
  removeMock.mockResolvedValue({ error: null });
  fromMock.mockReturnValue({ list: listMock, remove: removeMock });
});

describe('deleteCamera', () => {
  it('deletes through the guarded RPC, audits it, and sweeps the camera’s stored frames', async () => {
    listMock.mockResolvedValue({ data: [{ name: 'a.jpg' }, { name: 'b.jpg' }], error: null });
    const { sb, calls } = makeSb(DELETED);

    const result = await deleteCamera(sb, session, CAMERA);

    expect(calls).toEqual([{ name: 'remove_camera_safely', args: { p_camera_id: CAMERA } }]);
    expect(auditMock).toHaveBeenCalledWith(session, 'camera_deleted', {
      target_type: 'camera',
      target_id: CAMERA,
    });
    expect(removeMock).toHaveBeenCalledWith([
      `org/org-1/${CAMERA}/a.jpg`,
      `org/org-1/${CAMERA}/b.jpg`,
    ]);
    expect(result).toEqual({ disposition: 'deleted', imagesRemoved: 2, imagesLeftBehind: false });
  });

  it('retains history and images when the RPC removes a used camera', async () => {
    const { sb } = makeSb({ data: { disposition: 'removed' }, error: null });
    expect(await deleteCamera(sb, session, CAMERA)).toEqual({
      disposition: 'removed',
      imagesRemoved: 0,
      imagesLeftBehind: false,
    });
    expect(auditMock).toHaveBeenCalledWith(session, 'camera_removed', {
      target_type: 'camera',
      target_id: CAMERA,
    });
    expect(fromMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
  });

  it('never sweeps images when the removal result is unrecognized', async () => {
    const { sb } = makeSb({ data: null, error: null });
    await expect(deleteCamera(sb, session, CAMERA)).rejects.toThrow();
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('sweeps only the deleted camera’s own prefix', async () => {
    const { sb } = makeSb(DELETED);

    await deleteCamera(sb, session, CAMERA);

    expect(listMock).toHaveBeenCalledWith(`org/org-1/${CAMERA}`, { limit: 1000, offset: 0 });
  });

  it('pages past the first 1000 frames instead of reporting a truncated sweep as complete', async () => {
    // A busy webcam accumulates thousands. One `list` returns 1000 of them, and
    // the receipt quotes the number: stopping there deletes a tenth of the
    // facility's frames and tells the administrator they are all gone.
    listMock
      .mockResolvedValueOnce({ data: objects(1000, 0), error: null })
      .mockResolvedValueOnce({ data: objects(400, 1000), error: null });
    const { sb } = makeSb(DELETED);

    const result = await deleteCamera(sb, session, CAMERA);

    expect(listMock).toHaveBeenNthCalledWith(1, `org/org-1/${CAMERA}`, {
      limit: 1000,
      offset: 0,
    });
    expect(listMock).toHaveBeenNthCalledWith(2, `org/org-1/${CAMERA}`, {
      limit: 1000,
      offset: 1000,
    });
    expect(removeMock).toHaveBeenCalledTimes(2);
    expect(removeMock.mock.calls[0]?.[0]).toHaveLength(1000);
    expect(removeMock.mock.calls[1]?.[0]).toHaveLength(400);
    expect(removeMock.mock.calls[1]?.[0]).toContain(`org/org-1/${CAMERA}/frame-1399.jpg`);
    expect(result).toEqual({
      disposition: 'deleted',
      imagesRemoved: 1400,
      imagesLeftBehind: false,
    });
  });

  it('says frames were left behind when there are more than one sweep will page through', async () => {
    // Every page comes back full, so the prefix never ends. The row is already
    // gone; what must not happen is a receipt calling the partial sweep complete.
    listMock.mockResolvedValue({ data: objects(1000, 0), error: null });
    const { sb } = makeSb(DELETED);

    const result = await deleteCamera(sb, session, CAMERA);

    expect(listMock).toHaveBeenCalledTimes(20);
    expect(result).toEqual({
      disposition: 'deleted',
      imagesRemoved: 20_000,
      imagesLeftBehind: true,
    });
    expect(warnMock).toHaveBeenCalledWith(
      'camera image cleanup stopped at its page ceiling',
      expect.objectContaining({ cameraId: CAMERA, imagesRemoved: 20_000 }),
    );
  });

  it('keeps the frames an earlier batch did remove when a later batch fails', async () => {
    listMock
      .mockResolvedValueOnce({ data: objects(1000, 0), error: null })
      .mockResolvedValueOnce({ data: objects(5, 1000), error: null });
    removeMock
      .mockResolvedValueOnce({ error: null })
      .mockResolvedValueOnce({ error: { message: 'permission denied' } });
    const { sb } = makeSb(DELETED);

    const result = await deleteCamera(sb, session, CAMERA);

    expect(result).toEqual({ disposition: 'deleted', imagesRemoved: 1000, imagesLeftBehind: true });
  });

  it('reports nothing swept, and asks storage for nothing, when the camera had no frames', async () => {
    const { sb } = makeSb(DELETED);

    const result = await deleteCamera(sb, session, CAMERA);

    expect(removeMock).not.toHaveBeenCalled();
    expect(result).toEqual({ disposition: 'deleted', imagesRemoved: 0, imagesLeftBehind: false });
  });

  it('leaves the row and its frames alone when the RPC refuses, and carries its sentence', async () => {
    const { sb } = makeSb({
      data: null,
      error: { message: 'conflict: this camera is in the middle of a detection — try again' },
    });

    await expect(deleteCamera(sb, session, CAMERA)).rejects.toThrow(CameraDeleteError);
    expect(auditMock).not.toHaveBeenCalled();
    expect(listMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
  });

  it('keeps the refusal readable for the caller that has to relay it', async () => {
    const { sb } = makeSb({ data: null, error: { message: 'not found: camera' } });

    await expect(deleteCamera(sb, session, CAMERA)).rejects.toThrow('not found: camera');
  });

  it('keeps the deletion when the frames cannot be listed, and says they were left behind', async () => {
    listMock.mockResolvedValue({ data: null, error: { message: 'bucket unavailable' } });
    const { sb } = makeSb(DELETED);

    const result = await deleteCamera(sb, session, CAMERA);

    expect(result).toEqual({ disposition: 'deleted', imagesRemoved: 0, imagesLeftBehind: true });
    expect(warnMock).toHaveBeenCalledWith(
      'camera image cleanup failed',
      expect.objectContaining({ cameraId: CAMERA, message: 'bucket unavailable' }),
    );
  });

  it('says the frames were left behind when the bucket refuses the removal itself', async () => {
    listMock.mockResolvedValue({ data: [{ name: 'a.jpg' }], error: null });
    removeMock.mockResolvedValue({ error: { message: 'permission denied' } });
    const { sb } = makeSb(DELETED);

    const result = await deleteCamera(sb, session, CAMERA);

    // The camera row is already gone; a storage hiccup must not look like a
    // failed delete, but the caller still has to be able to say the bytes stayed.
    expect(result).toEqual({ disposition: 'deleted', imagesRemoved: 0, imagesLeftBehind: true });
    expect(warnMock).toHaveBeenCalledTimes(1);
  });
});
