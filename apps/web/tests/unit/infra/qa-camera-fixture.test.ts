import { describe, expect, it, vi } from 'vitest';
import {
  canRecoverQaCamera,
  deleteDisposableQaCamera,
  parseQaCameraFixture,
  type QaCameraFixture,
  type QaCameraSnapshot,
  type QaCameraCleanupStore,
} from '../../e2e/helpers/qa-camera-fixture';

const marker: QaCameraFixture = {
  suite: 'argus-camera-v1',
  repository: 'ProcureMateLLC/procuremate',
  roomName: 'QA Argus Stock Bay mukfo11w',
  owner: { kind: 'github', runId: '36356617504', attempt: 1 },
};
const current = { kind: 'github' as const, runId: '36357973414', attempt: 2 };
const completed = {
  id: 36356617504,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'cancelled',
  path: '.github/workflows/test.yml',
  repository: { full_name: 'ProcureMateLLC/procuremate' },
};
const camera: QaCameraSnapshot = {
  id: 'camera-1',
  organizationId: 'qa-org',
  roomId: 'room-1',
  roomName: marker.roomName,
  connectionType: 'webcam',
  agentId: null,
  agentRef: null,
  ipAddress: null,
  rtspUrl: null,
  fixture: marker,
  questions: [{ id: 'question-1', status: 'needs_review', fixtureCameraId: 'camera-1' }],
  eventCount: 0,
  stockReviewCount: 0,
  stockChangeCount: 0,
};

function store(snapshot: QaCameraSnapshot | null = camera): QaCameraCleanupStore {
  return {
    load: vi.fn().mockResolvedValue(snapshot),
    deleteQuestions: vi.fn().mockResolvedValue(['question-1']),
    deleteCamera: vi.fn().mockResolvedValue(true),
  };
}

describe('QA camera cancellation recovery', () => {
  it('recovers a completed cancelled attempt even when its creator lost the insert response', () => {
    const foundAfterCancellation = parseQaCameraFixture({ qa_camera_fixture: marker });
    expect(foundAfterCancellation).toEqual(marker);
    expect(canRecoverQaCamera(marker, current, completed)).toBe(true);
  });

  it.each(['in_progress', 'queued', 'waiting', 'requested'])('preserves a %s attempt', (status) => {
    expect(canRecoverQaCamera(marker, current, { ...completed, status })).toBe(false);
  });

  it('preserves the current attempt, other repositories, other attempts and unrelated workflows', () => {
    expect(canRecoverQaCamera(marker, marker.owner, completed)).toBe(false);
    expect(canRecoverQaCamera(marker, current, { ...completed, run_attempt: 2 })).toBe(false);
    expect(canRecoverQaCamera(marker, current, { ...completed, id: 999 })).toBe(false);
    expect(
      canRecoverQaCamera(marker, current, { ...completed, path: '.github/workflows/other.yml' }),
    ).toBe(false);
    expect(
      canRecoverQaCamera(marker, current, {
        ...completed,
        repository: { full_name: 'other/repo' },
      }),
    ).toBe(false);
    expect(canRecoverQaCamera(marker, current, { ...completed, conclusion: null })).toBe(false);
  });

  it('does not claim legacy, malformed or local fixtures as cancelled CI work', () => {
    expect(parseQaCameraFixture({})).toBeNull();
    expect(() =>
      parseQaCameraFixture({ qa_camera_fixture: { ...marker, repository: 'other/repo' } }),
    ).toThrow();
    const local = { ...marker, owner: { kind: 'local' as const, executionId: 'local-run' } };
    expect(canRecoverQaCamera(local, current, completed)).toBe(false);
    expect(canRecoverQaCamera(marker, local.owner, completed)).toBe(false);
  });

  it('deletes its fake question before its camera, preserving rooms and stock', async () => {
    const io = store();
    await deleteDisposableQaCamera(io, 'qa-org', camera.id, marker);
    expect(io.deleteQuestions).toHaveBeenCalledWith(camera, ['question-1']);
    expect(io.deleteCamera).toHaveBeenCalledWith(camera);
    expect(vi.mocked(io.deleteQuestions).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(io.deleteCamera).mock.invocationCallOrder[0]!,
    );
  });

  it.each([
    { organizationId: 'customer-org' },
    { roomName: 'Customer cabinet' },
    { connectionType: 'rtsp' },
    { agentRef: 'real-helper' },
    { agentId: 'real-helper' },
    { ipAddress: '192.0.2.1' },
    { rtspUrl: 'rtsp://camera' },
    { fixture: { ...marker, owner: { ...current } } },
    { questions: [{ id: 'question-1', status: 'applied', fixtureCameraId: camera.id }] },
    { questions: [{ id: 'question-1', status: 'needs_review', fixtureCameraId: null }] },
    { eventCount: 1 },
    { stockReviewCount: 1 },
    { stockChangeCount: 1 },
  ])('refuses changed ownership or real history: %j', async (change) => {
    const io = store({ ...camera, ...change });
    await expect(deleteDisposableQaCamera(io, 'qa-org', camera.id, marker)).rejects.toThrow();
    expect(io.deleteQuestions).not.toHaveBeenCalled();
    expect(io.deleteCamera).not.toHaveBeenCalled();
  });

  it('stops when a question delete errors or loses a concurrent status change', async () => {
    for (const fail of [true, false]) {
      const io = store();
      if (fail)
        vi.mocked(io.deleteQuestions).mockRejectedValue(new Error('database refused delete'));
      else vi.mocked(io.deleteQuestions).mockResolvedValue([]);
      await expect(deleteDisposableQaCamera(io, 'qa-org', camera.id, marker)).rejects.toThrow();
      expect(io.deleteCamera).not.toHaveBeenCalled();
    }
  });

  it('surfaces a camera deletion refusal and tolerates an already-cleaned ID', async () => {
    const io = store();
    vi.mocked(io.deleteCamera).mockResolvedValue(false);
    await expect(deleteDisposableQaCamera(io, 'qa-org', camera.id, marker)).rejects.toThrow();
    const alreadyGone = store(null);
    await deleteDisposableQaCamera(alreadyGone, 'qa-org', camera.id, marker);
    expect(alreadyGone.deleteCamera).not.toHaveBeenCalled();
  });
});
