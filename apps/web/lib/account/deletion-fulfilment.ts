import { z } from 'zod';

export const deletionSteps = [
  'ownership_billing',
  'provider_revocation',
  'personal_files',
  'personal_fields',
  'auth_erasure',
  'verification',
  'completion_notice',
] as const;

const timestamp = z.string().datetime({ offset: true });
const operatorRef = z.string().regex(/^[a-zA-Z0-9_/-]{1,100}$/);
const caseInputSchema = z
  .object({
    projectRef: z.string().regex(/^[a-z0-9-]{1,100}$/),
    caseId: z.string().uuid(),
    userId: z.string().uuid(),
    requestedAt: timestamp,
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    operatorRef,
    retainUntil: timestamp,
  })
  .strict();

export type DeletionCaseInput = z.infer<typeof caseInputSchema>;

export function buildDeletionCaseInput(value: unknown): DeletionCaseInput {
  return caseInputSchema.parse(value);
}

export const deletionCaseSchema = z.object({
  id: z.string().uuid(),
  user_id: z.string().uuid(),
  requested_at: timestamp,
  manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  operator_ref: operatorRef,
  retain_until: timestamp,
  completed_steps: z.number().int().min(0).max(7),
  status: z.enum(['processing', 'completed']),
});

const claimedRequestSchema = z.object({
  status: z.literal('processing'),
  requested_at: timestamp,
});

/** Trusted operator IO only. Never expose this through a user-facing route. */
export interface DeletionAuthPort {
  loadCase: (caseId: string) => Promise<unknown>;
  loadRequest: (userId: string) => Promise<unknown>;
  /** Only a verified Auth user_not_found response means false. Other errors throw. */
  identityExists: (userId: string) => Promise<boolean>;
  eraseIdentity: (userId: string) => Promise<void>;
  recordAuthErasure: (caseId: string, operatorRef: string) => Promise<void>;
}

function sameInstant(left: string, right: string): boolean {
  return Date.parse(left) === Date.parse(right);
}

/**
 * Only the Auth step is automated. The earlier evidence is a human operator's
 * attestation of actual completed work against the approved manifest, not an
 * automatic claim that files, provider grants or retained records were erased.
 * The database rejects cancelled/stale claims and serializes each checkpoint.
 */
export async function eraseClaimedAuthIdentity(
  value: unknown,
  confirmation: string,
  io: DeletionAuthPort,
): Promise<void> {
  const input = buildDeletionCaseInput(value);
  if (confirmation !== `ERASE ${input.projectRef} ${input.caseId}`) {
    throw new Error('Confirm the exact project and case before executing Auth erasure.');
  }
  const record = deletionCaseSchema.parse(await io.loadCase(input.caseId));
  if (
    record.id !== input.caseId ||
    record.user_id !== input.userId ||
    record.manifest_sha256 !== input.manifestSha256 ||
    record.operator_ref !== input.operatorRef ||
    !sameInstant(record.requested_at, input.requestedAt) ||
    !sameInstant(record.retain_until, input.retainUntil)
  ) {
    throw new Error('The case does not match the approved request and manifest.');
  }
  if (record.status !== 'processing' || record.completed_steps !== 4) {
    throw new Error('Auth erasure requires all four prerequisites and an unfinished Auth step.');
  }
  if (await io.identityExists(record.user_id)) {
    const request = claimedRequestSchema.safeParse(await io.loadRequest(record.user_id));
    if (!request.success || !sameInstant(request.data.requested_at, record.requested_at)) {
      throw new Error('The exact claimed request is no longer present.');
    }
    await io.eraseIdentity(record.user_id);
    if (await io.identityExists(record.user_id)) {
      throw new Error('The Auth identity still exists; the case remains in progress.');
    }
  }
  // Recovery after a lost API/checkpoint response is safe because the durable
  // case survived deletion. A missing user with no case never reaches here.
  await io.recordAuthErasure(record.id, input.operatorRef);
}
