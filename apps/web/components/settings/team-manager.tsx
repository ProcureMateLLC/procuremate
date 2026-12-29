'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { track } from '@/lib/analytics/track';
import { useToast } from '@/components/ui/toast';
import type { PendingInvite } from '@/lib/team/invitations-load';
import { ROLE_DESCRIPTION } from '@/lib/team/roles';

interface Member {
  id: string;
  email: string;
  name: string | null;
  role: 'owner' | 'manager' | 'staff';
  created_at: string;
}

export function TeamManager({
  members,
  pendingInvites,
  currentUserId,
  canInvite,
  canRemove,
}: {
  members: Member[];
  pendingInvites: PendingInvite[];
  currentUserId: string;
  canInvite: boolean;
  /** Owner-only: `remove_member` rejects managers (migration 0111). */
  canRemove: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const [email, setEmail] = useState('');
  // No default role — the inviter must choose one explicitly (PM-316). A silent
  // 'staff' default is exactly how invited admins used to land view-only.
  const [role, setRole] = useState<'manager' | 'staff' | ''>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  async function invite() {
    if (!email.trim() || !role) return;
    setBusy(true);
    setError(null);
    setInfo(null);
    const res = await fetch('/api/team', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, role }),
    });
    setBusy(false);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      setError(body?.error?.message ?? 'Invite failed');
      return;
    }
    track('team_member_invited', { role });
    const body = (await res.json().catch(() => null)) as {
      data?: { emailSent?: boolean; suppressed?: boolean; acceptUrl?: string };
    } | null;
    const acceptUrl = body?.data?.acceptUrl;
    if (acceptUrl && body?.data?.suppressed) {
      // A previously bounced or complained address. Saying "not configured"
      // here sends the admin off to check settings that are perfectly fine,
      // when the actionable fact is that this address cannot receive mail.
      toast.success(
        'Invitation created',
        'That address has bounced or reported us as spam before, so we could not email it. Send them the link below.',
      );
      setInfo(`Invite link for ${email}: ${acceptUrl}`);
    } else if (acceptUrl) {
      // Email not configured (e.g. local dev) — surface the link to copy.
      toast.success('Invitation created', 'Email is not configured; copy the link below.');
      setInfo(`Invite link for ${email}: ${acceptUrl}`);
    } else {
      toast.success('Invitation sent', `${email} will get a link to join.`);
      setInfo(`Invitation email sent to ${email}.`);
    }
    setEmail('');
    setRole('');
    router.refresh();
  }

  async function patchMember(user_id: string, change: { role?: Member['role']; remove?: boolean }) {
    setBusy(true);
    setError(null);
    const res = await fetch('/api/team', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id, ...change }),
    });
    setBusy(false);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      setError(humanTeamError(body?.error?.message));
      return;
    }
    router.refresh();
  }

  // Resend re-issues the invite (create_invitation supersedes the old pending one
  // with a fresh 7-day link) and re-emails it. Owner-role invites can't go through
  // the invite endpoint's manager/staff schema, so they only offer Revoke.
  async function resendInvite(inv: PendingInvite) {
    if (inv.role === 'owner') return;
    setBusy(true);
    setError(null);
    setInfo(null);
    const res = await fetch('/api/team', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: inv.email, role: inv.role }),
    });
    setBusy(false);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      setError(body?.error?.message ?? 'Could not resend the invite');
      return;
    }
    toast.success('Invitation resent', `A fresh link is on its way to ${inv.email}.`);
    router.refresh();
  }

  async function revokeInvite(inv: PendingInvite) {
    const okConfirm = await confirm({
      title: `Revoke the invite for ${inv.email}?`,
      description: 'Their pending link stops working immediately. You can invite them again later.',
      confirmLabel: 'Revoke',
      destructive: true,
    });
    if (!okConfirm) return;
    setBusy(true);
    setError(null);
    const res = await fetch('/api/team', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revoke_token: inv.token }),
    });
    setBusy(false);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      setError(body?.error?.message ?? 'Could not revoke the invite');
      return;
    }
    toast.success('Invitation revoked', `${inv.email} can no longer use their link.`);
    router.refresh();
  }

  return (
    <div className="space-y-6">
      {canInvite && (
        <Card>
          <CardHeader>
            <CardTitle>Invite teammate</CardTitle>
            <CardDescription>
              They&apos;ll get an email with a single-use link to join (expires in 7 days).
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid gap-3 md:grid-cols-[1fr_180px_auto]">
              <div className="space-y-1">
                <Label>Email</Label>
                <Input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="teammate@example.com"
                />
              </div>
              <div className="space-y-1">
                <Label>Role</Label>
                <Select
                  value={role}
                  onChange={(e) => setRole(e.target.value as 'manager' | 'staff' | '')}
                >
                  <option value="" disabled>
                    Choose a role…
                  </option>
                  <option value="staff">Staff — view only</option>
                  <option value="manager">Manager — can manage locations</option>
                </Select>
              </div>
              <div className="flex items-end">
                <Button
                  onClick={() => void invite()}
                  disabled={busy || !email.trim() || !role}
                  className="w-full"
                >
                  {busy ? 'Inviting…' : 'Send invite'}
                </Button>
              </div>
            </div>
            {role && <p className="mt-2 text-body-sm text-navy-50">{ROLE_DESCRIPTION[role]}</p>}
            {error && <p className="mt-2 text-body-sm text-destructive">{error}</p>}
            {info && <p className="mt-2 text-body-sm text-green">{info}</p>}
          </CardContent>
        </Card>
      )}

      {canInvite && pendingInvites.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Pending invitations</CardTitle>
            <CardDescription>
              {pendingInvites.length} awaiting acceptance — they harbor&apos;t joined yet.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="divide-y">
              {pendingInvites.map((inv) => (
                <li key={inv.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                  <div>
                    <p className="font-medium">{inv.email}</p>
                    <p className="text-tiny font-medium uppercase tracking-wider text-navy-50">
                      Invited {new Date(inv.invitedAt).toLocaleDateString()} · expires{' '}
                      {new Date(inv.expiresAt).toLocaleDateString()}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant="secondary">{inv.role}</Badge>
                    {inv.role !== 'owner' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void resendInvite(inv)}
                        disabled={busy}
                      >
                        Resend
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void revokeInvite(inv)}
                      disabled={busy}
                    >
                      Revoke
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Members</CardTitle>
          <CardDescription>{members.length} total</CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="divide-y">
            {members.map((m) => {
              const isMe = m.id === currentUserId;
              return (
                <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                  <div>
                    <p className="font-medium">
                      {m.name ?? m.email}{' '}
                      {isMe && (
                        <span className="text-tiny font-medium uppercase tracking-wider text-navy-50">
                          (you)
                        </span>
                      )}
                    </p>
                    {/* Only show the email as a secondary line when there's a real
                        name above it — otherwise the name line already is the email
                        and this just repeats it (uppercased). */}
                    {m.name && (
                      <p className="text-tiny font-medium uppercase tracking-wider text-navy-50">
                        {m.email}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant={m.role === 'owner' ? 'default' : 'secondary'}>{m.role}</Badge>
                    {canInvite && !isMe && (
                      <>
                        <Select
                          value={m.role}
                          onChange={(e) =>
                            void patchMember(m.id, { role: e.target.value as Member['role'] })
                          }
                          className="w-40"
                          title={ROLE_DESCRIPTION[m.role]}
                          disabled={busy}
                        >
                          <option value="staff">Staff — view only</option>
                          <option value="manager">Manager — can manage</option>
                          <option value="owner">Owner — full access</option>
                        </Select>
                        {canRemove ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              void (async () => {
                                const ok = await confirm({
                                  title: `Remove ${m.name ?? m.email}?`,
                                  description:
                                    'Their access is disabled immediately, but the account and its history are kept — you can re-invite them later.',
                                  confirmLabel: 'Remove',
                                  destructive: true,
                                });
                                if (ok) void patchMember(m.id, { remove: true });
                              })();
                            }}
                            disabled={busy}
                          >
                            Remove
                          </Button>
                        ) : null}
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}

/**
 * Turn a raw Postgres RAISE into something a facility admin can act on. The
 * team RPCs surface their guard messages verbatim, and "forbidden: only owners
 * can remove members" is not an instruction anyone can follow.
 */
export function humanTeamError(message: unknown): string {
  if (typeof message !== 'string' || message.trim() === '') return 'Update failed';
  if (message.includes('only owners can remove')) {
    return 'Only an owner can remove a teammate. Ask an owner to do this.';
  }
  if (message.includes('cannot remove yourself')) {
    return 'You can’t remove your own access.';
  }
  if (message.includes('forbidden')) {
    return 'Your role can’t make that change.';
  }
  return message;
}
