import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { Share } from 'react-native';
import { AppScreen } from '../src/components/ui/app-screen';
import { Button } from '../src/components/ui/button';
import { StatePanel } from '../src/components/ui/state-panel';
import { TeamScreen } from '../src/features/settings/team-screen';
import { inviteMember, loadTeam, updateMember } from '../src/lib/api/team';
import { isApiProblem } from '../src/lib/api/envelope';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../src/lib/query/query-key';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function TeamRoute() {
  const { state } = useSessionBootstrap();
  const router = useRouter();
  const onBack = () => goBackOrReplace(router, '/settings');
  if (
    (state.status !== 'ready' && state.status !== 'offline_cached') ||
    state.bootstrap.organization === null
  )
    return null;
  if (state.bootstrap.role === 'staff')
    return (
      <AppScreen>
        <StatePanel
          title="Manager access required"
          description="Ask a manager to update your team."
          actionLabel="Back to Settings"
          onAction={onBack}
        />
      </AppScreen>
    );
  return (
    <TeamWorkspace
      key={`${state.bootstrap.user.id}:${state.bootstrap.organization.id}`}
      bootstrap={state.bootstrap}
      online={state.status === 'ready'}
      onBack={onBack}
    />
  );
}

function TeamWorkspace({
  bootstrap,
  online,
  onBack,
}: Readonly<{ bootstrap: ReadyMobileBootstrap; online: boolean; onBack: () => void }>) {
  const query = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'team',
    ),
    queryFn: ({ signal }) => loadTeam({ signal }),
    enabled: online,
  });
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [message, setMessage] = useState<string | null>(null);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  async function run(action: () => Promise<void>): Promise<boolean> {
    if (!online || inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    setMessage(null);
    setInviteLink(null);
    try {
      await action();
      await query.refetch();
      return true;
    } catch (error) {
      setMessage(isApiProblem(error) ? error.message : 'Could not update the team. Try again.');
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  if (query.data === undefined)
    return (
      <AppScreen>
        <StatePanel
          title={
            query.isError
              ? 'Team could not load'
              : online
                ? 'Loading team'
                : 'Reconnect to manage your team'
          }
          description={
            query.isError
              ? 'Try again to load the latest members.'
              : 'Team changes need a connection.'
          }
          actionLabel="Back to Settings"
          onAction={onBack}
        />
        {query.isError ? (
          <Button
            label="Try again"
            onPress={async () => {
              await query.refetch();
            }}
          />
        ) : null}
      </AppScreen>
    );
  return (
    <>
      {inviteLink ? (
        <Button
          label="Share invitation link"
          onPress={async () => {
            try {
              await Share.share({ message: inviteLink });
            } catch {
              setMessage('Could not open sharing. Try again.');
            }
          }}
        />
      ) : null}
      <TeamScreen
        data={query.data}
        currentUserId={bootstrap.user.id}
        busy={busy || !online}
        message={message ?? (!online ? 'Reconnect to make team changes.' : null)}
        onBack={onBack}
        onInvite={(email, role) =>
          run(async () => {
            const result = await inviteMember(email, role);
            setInviteLink(result.acceptUrl ?? null);
            setMessage(
              result.emailSent
                ? 'Invitation sent.'
                : 'Invitation created, but email was not delivered. Share the invitation link instead.',
            );
          })
        }
        onChangeRole={async (id, role) => {
          await run(async () => {
            await updateMember({ user_id: id, role });
            setMessage('Role updated.');
          });
        }}
        onRemove={async (id) => {
          await run(async () => {
            await updateMember({ user_id: id, remove: true });
            setMessage('Access removed.');
          });
        }}
        onRevoke={async (token) => {
          await run(async () => {
            await updateMember({ revoke_token: token });
            setMessage('Invitation revoked.');
          });
        }}
      />
    </>
  );
}
