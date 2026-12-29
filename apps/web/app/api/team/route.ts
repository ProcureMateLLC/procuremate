import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok, failInternal } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { ToolError } from '@/lib/chat/sanitize';
import { getRequestOrigin } from '@/lib/url/origin';
import { inviteTeammate } from '@/lib/team/invite';
import {
  assertNotSelfLockout,
  changeMemberRole,
  removeMember,
  revokeInvitation,
} from '@/lib/team/manage';
import { loadTeamMembers } from '@/lib/team/members-load';

const inviteSchema = z.object({
  email: z.string().email(),
  role: z.enum(['manager', 'staff']),
});

const updateSchema = z.object({
  user_id: z.string().uuid().optional(),
  role: z.enum(['owner', 'manager', 'staff']).optional(),
  // Deactivate (soft-remove) a member: disables access, never deletes the
  // account (gated remove_member RPC sets removed_at; hard-delete is impossible
  // — the users DELETE policy is dropped, migration 0110).
  remove: z.boolean().optional(),
  // Revoke a pending invitation by its token.
  revoke_token: z.string().uuid().optional(),
});

export async function GET() {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const supabase = await createClient();
    try {
      return ok(await loadTeamMembers(supabase, session.organizationId));
    } catch (e) {
      return failInternal(e);
    }
  } catch (error) {
    return fromError(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (!canAdminister(session.role)) return fail('You don’t have access to invite teammates', 403);

    const body = inviteSchema.parse(await req.json());
    const supabase = await createClient();

    // The invite itself (RPC → email → audit) is lib/team/invite.ts, shared
    // with Argus's invite-teammate action so the two can never drift.
    const sent = await inviteTeammate(supabase, session, {
      email: body.email,
      role: body.role,
      origin: getRequestOrigin(req),
    });

    // Return the accept URL so the UI can offer a copy-link fallback when the
    // email did not go out. `suppressed` distinguishes WHY: since suppression
    // moved into `sendEmail`, a hard-bounced or spam-complained address also
    // returns ok:false, and the UI was telling those users "Email is not
    // configured" — false, and it hides the one fact they can act on.
    return ok({
      emailSent: sent.emailSent,
      suppressed: sent.suppressed,
      acceptUrl: sent.emailSent ? undefined : sent.acceptUrl,
    });
  } catch (err) {
    // The RPC's refusal is the message the Settings page shows verbatim, with
    // the status it always had.
    if (err instanceof ToolError) {
      return fail(err.detail, err.category === 'permission denied' ? 403 : 400);
    }
    return fromError(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (!canAdminister(session.role)) return fail('You don’t have access to manage the team', 403);

    const body = updateSchema.parse(await req.json());
    const supabase = await createClient();

    // Each change (guarded RPC or org-scoped update → audit) is
    // lib/team/manage.ts, shared with Argus's team actions so the two can
    // never drift; its refusals are ToolErrors, mapped below.
    if (body.revoke_token) {
      await revokeInvitation(supabase, session, body.revoke_token);
      return ok({ revoked: true });
    }

    if (!body.user_id) return fail('user_id required', 400);
    assertNotSelfLockout(session, { userId: body.user_id, role: body.role, remove: body.remove });
    if (body.remove) {
      await removeMember(supabase, session, body.user_id);
      return ok({ removed: true });
    }
    if (body.role) {
      await changeMemberRole(supabase, session, { userId: body.user_id, role: body.role });
      return ok({ updated: true });
    }
    return ok({ noop: true });
  } catch (err) {
    // The seam's refusals — the self-lockout sentence, an RPC's `forbidden: …`,
    // the zero-row role update — are the messages the Settings page shows
    // verbatim, with the status each always had.
    if (err instanceof ToolError) {
      return fail(err.detail, err.category === 'permission denied' ? 403 : 400);
    }
    return fromError(err);
  }
}
