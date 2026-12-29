import { updateEmail } from '../../lib/auth/client';
import { updateProfileName } from '../../lib/api/profile';
import type { ReadyMobileBootstrap } from '../../lib/query/query-key';
import { ProfileScreen } from './profile-screen';
import { useAiUsage } from './use-ai-usage';

export function LiveProfileScreen({
  bootstrap,
  onBack,
  onOpenAdministration,
  allowProfileChanges = false,
  onProfileSaved,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onBack: () => void;
  onOpenAdministration?: (destination: 'team' | 'billing') => void;
  allowProfileChanges?: boolean;
  onProfileSaved?: () => void;
}>) {
  const usage = useAiUsage(bootstrap);
  return (
    <ProfileScreen
      bootstrap={bootstrap}
      onChangeEmail={allowProfileChanges ? updateEmail : undefined}
      onChangeName={
        allowProfileChanges
          ? async (name) => {
              const saved = await updateProfileName(name);
              onProfileSaved?.();
              return saved.name;
            }
          : undefined
      }
      onBack={onBack}
      onOpenAdministration={onOpenAdministration}
      onRetryUsage={() => void usage.refetch()}
      usage={usage.data ?? null}
      usageError={
        usage.error === null
          ? null
          : usage.error instanceof Error
            ? usage.error.message
            : 'AI usage could not load'
      }
    />
  );
}
