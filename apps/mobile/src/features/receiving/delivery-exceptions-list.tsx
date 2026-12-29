import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Text } from 'react-native';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import {
  loadDeliveryExceptions,
  resolveDeliveryException,
  type DeliveryException,
} from '../../lib/api/delivery-exceptions';
import { isApiProblem } from '../../lib/api/envelope';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';

export function DeliveryExceptionsList({
  bootstrap,
  online,
}: Readonly<{ bootstrap: ReadyMobileBootstrap; online: boolean }>) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const query = useQuery({
    queryKey: mobileProductQueryKey(scope, 'receiving-exceptions'),
    queryFn: ({ signal }) => loadDeliveryExceptions({ signal }),
  });
  if (query.isPending) return null;
  if (query.isError)
    return (
      <StatePanel
        title="Delivery problems could not load"
        description="Try again to see supplier follow-ups."
        actionLabel="Try again"
        onAction={() => void query.refetch()}
        tone="error"
      />
    );
  if (!query.data.length) return null;
  return (
    <>
      <Text
        accessibilityRole="header"
        style={[theme.typography.title, { color: theme.colors.text }]}
      >
        Supplier follow-up
      </Text>
      {query.data.map((issue) => (
        <ExceptionRow
          key={issue.id}
          issue={issue}
          canResolve={
            online && bootstrap.role !== 'staff' && bootstrap.capabilities.atomic_receiving
          }
          onResolved={async () => {
            await queryClient.invalidateQueries({
              queryKey: mobileProductQueryKey(scope, 'receiving-exceptions'),
            });
          }}
        />
      ))}
    </>
  );
}
function ExceptionRow({
  issue,
  canResolve,
  onResolved,
}: Readonly<{ issue: DeliveryException; canResolve: boolean; onResolved: () => Promise<void> }>) {
  const theme = useAppTheme();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const busy = useRef(false);
  const submit = async () => {
    if (busy.current || !note.trim()) return;
    busy.current = true;
    setPending(true);
    setProblem(null);
    try {
      await resolveDeliveryException(issue.id, note.trim());
      await onResolved();
    } catch (error) {
      setProblem(
        isApiProblem(error)
          ? error.message
          : error instanceof Error
            ? error.message
            : 'Follow-up could not be saved.',
      );
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  return (
    <Card>
      <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
        {issue.productName}
      </Text>
      <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
        {issue.kind === 'partial'
          ? 'Partial delivery'
          : issue.kind === 'wrong_item'
            ? 'Wrong item'
            : 'Damaged goods'}{' '}
        · {issue.usableQuantity} usable of {issue.expectedQuantity} ordered
        {issue.rejectedQuantity > 0 ? ` · ${issue.rejectedQuantity} rejected` : ''}
      </Text>
      {issue.notes ? (
        <Text style={[theme.typography.body, { color: theme.colors.text }]}>{issue.notes}</Text>
      ) : null}
      {canResolve ? (
        open ? (
          <>
            <Input
              label="How was this resolved?"
              value={note}
              onChangeText={setNote}
              editable={!pending}
              maxLength={2000}
              hint="Record the refund, replacement arrangement, or supplier response. This does not add stock."
            />
            {problem ? (
              <StatePanel title="Follow-up was not saved" description={problem} tone="error" />
            ) : null}
            <Button
              label={pending ? 'Saving…' : 'Resolve issue'}
              disabled={pending || !note.trim()}
              onPress={() => void submit()}
            />
            <Button
              label="Cancel"
              disabled={pending}
              onPress={() => setOpen(false)}
              variant="quiet"
            />
          </>
        ) : (
          <Button
            label="Record supplier follow-up"
            onPress={() => setOpen(true)}
            variant="secondary"
          />
        )
      ) : null}
    </Card>
  );
}
