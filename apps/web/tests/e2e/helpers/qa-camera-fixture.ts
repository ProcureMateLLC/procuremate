import { z } from 'zod';

export const qaCameraOwnerSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('github'),
      runId: z.string().regex(/^[1-9]\d{0,19}$/),
      attempt: z.number().int().positive(),
    })
    .strict(),
  z.object({ kind: z.literal('local'), executionId: z.string().min(1) }).strict(),
]);
const fixtureSchema = z
  .object({
    suite: z.literal('argus-camera-v1'),
    repository: z.literal('ProcureMateLLC/procuremate'),
    roomName: z.string().regex(/^QA Argus Stock Bay [a-z0-9]+$/),
    owner: qaCameraOwnerSchema,
  })
  .strict();

export type QaCameraFixture = z.infer<typeof fixtureSchema>;
export type QaCameraOwner = QaCameraFixture['owner'];

export function parseQaCameraFixture(deviceInfo: unknown): QaCameraFixture | null {
  const container = z.object({ qa_camera_fixture: z.unknown().optional() }).safeParse(deviceInfo);
  if (!container.success || container.data.qa_camera_fixture === undefined) return null;
  return fixtureSchema.parse(container.data.qa_camera_fixture);
}

export function sameQaCameraOwner(a: QaCameraOwner, b: QaCameraOwner): boolean {
  return a.kind === 'github' && b.kind === 'github'
    ? a.runId === b.runId && a.attempt === b.attempt
    : a.kind === 'local' && b.kind === 'local' && a.executionId === b.executionId;
}

/** GitHub must confirm the exact completed attempt, never merely an old timestamp. */
export function canRecoverQaCamera(
  fixture: QaCameraFixture,
  current: QaCameraOwner,
  response: unknown,
): boolean {
  return isVerifiedCompletedAttempt(fixture.owner, current, response);
}

export function isVerifiedCompletedAttempt(
  owner: QaCameraOwner,
  current: QaCameraOwner,
  response: unknown,
  allowedWorkflowPaths: readonly string[] = ['.github/workflows/test.yml'],
): boolean {
  if (owner.kind !== 'github' || current.kind !== 'github' || sameQaCameraOwner(owner, current))
    return false;
  const run = z
    .object({
      id: z.number().int().positive(),
      run_attempt: z.number().int().positive(),
      status: z.literal('completed'),
      conclusion: z.string().min(1),
      path: z.string().refine((path) => allowedWorkflowPaths.includes(path)),
      repository: z.object({ full_name: z.literal('ProcureMateLLC/procuremate') }),
    })
    .safeParse(response);
  return (
    run.success && String(run.data.id) === owner.runId && run.data.run_attempt === owner.attempt
  );
}

export interface QaCameraSnapshot {
  id: string;
  organizationId: string;
  roomId: string;
  roomName: string;
  connectionType: string;
  agentId: string | null;
  agentRef: string | null;
  ipAddress: string | null;
  rtspUrl: string | null;
  fixture: QaCameraFixture | null;
  questions: { id: string; status: string; fixtureCameraId: unknown }[];
  eventCount: number;
  stockReviewCount: number;
  stockChangeCount: number;
}

export interface QaCameraCleanupStore {
  load(id: string): Promise<QaCameraSnapshot | null>;
  deleteQuestions(camera: QaCameraSnapshot, ids: string[]): Promise<string[]>;
  deleteCamera(camera: QaCameraSnapshot): Promise<boolean>;
}

/** Both normal teardown and cancellation recovery pass the same ownership/history guards. */
export async function deleteDisposableQaCamera(
  store: QaCameraCleanupStore,
  organizationId: string,
  id: string,
  expected: QaCameraFixture,
): Promise<void> {
  const camera = await store.load(id);
  if (!camera) return;
  if (
    camera.id !== id ||
    camera.organizationId !== organizationId ||
    camera.roomName !== expected.roomName ||
    !camera.fixture ||
    camera.fixture.roomName !== expected.roomName ||
    !sameQaCameraOwner(camera.fixture.owner, expected.owner) ||
    camera.connectionType !== 'webcam' ||
    camera.agentId !== null ||
    camera.agentRef !== null ||
    camera.ipAddress !== null ||
    camera.rtspUrl !== null ||
    camera.eventCount !== 0 ||
    camera.stockReviewCount !== 0 ||
    camera.stockChangeCount !== 0 ||
    camera.questions.some(
      (q) => q.fixtureCameraId !== id || !['needs_review', 'discarded'].includes(q.status),
    )
  )
    throw new Error('Refusing to clean a QA camera with changed ownership or non-fixture history');

  const ids = camera.questions.map((q) => q.id);
  if (ids.length) {
    const removed = await store.deleteQuestions(camera, ids);
    if (removed.length !== ids.length || ids.some((questionId) => !removed.includes(questionId))) {
      throw new Error('QA question cleanup changed concurrently or did not delete every fixture');
    }
  }
  if (!(await store.deleteCamera(camera)))
    throw new Error('QA camera cleanup did not remove the expected fixture');
}
