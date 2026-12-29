import type { MobileReceivingDelivery } from '@procuremate/shared-types';
import { useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import {
  receiveDeliveryException,
  type DeliveryExceptionInput,
} from '../../lib/api/delivery-exceptions';
import { isApiProblem } from '../../lib/api/envelope';
import { useAppTheme } from '../../theme/use-app-theme';

const kinds = [
  ['partial', 'Partial delivery'],
  ['wrong_item', 'Wrong item'],
  ['damaged', 'Damaged goods'],
] as const;
export function DeliveryExceptionForm({
  delivery,
  onCancel,
  onSaved,
}: Readonly<{
  delivery: MobileReceivingDelivery;
  onCancel: () => void;
  onSaved: () => Promise<void>;
}>) {
  const theme = useAppTheme();
  const [kind, setKind] = useState<DeliveryExceptionInput['kind']>('partial');
  const [usable, setUsable] = useState('0');
  const [rejected, setRejected] = useState('');
  const [notes, setNotes] = useState('');
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [locked, setLocked] = useState(false);
  const request = useRef<{ body: DeliveryExceptionInput; key: string } | null>(null);
  const busy = useRef(false);
  const usableQuantity = kind === 'wrong_item' ? 0 : Number(usable);
  const rejectedQuantity = kind === 'partial' ? 0 : Number(rejected);
  const valid =
    (kind === 'wrong_item' || /^\d+$/.test(usable)) &&
    (kind === 'partial' || /^\d+$/.test(rejected)) &&
    Number.isSafeInteger(usableQuantity) &&
    usableQuantity >= 0 &&
    usableQuantity <= 100000 &&
    Number.isSafeInteger(rejectedQuantity) &&
    rejectedQuantity >= 0 &&
    rejectedQuantity <= 100000 &&
    (kind === 'partial'
      ? delivery.expectedQuantity !== null && usableQuantity < delivery.expectedQuantity
      : rejectedQuantity > 0);
  const submit = async () => {
    if (!valid || busy.current) return;
    busy.current = true;
    setPending(true);
    setLocked(true);
    setProblem(null);
    request.current ??= {
      body: {
        recommendationId: delivery.id,
        kind,
        usableQuantity,
        rejectedQuantity,
        notes: notes.trim(),
      },
      key: `exception-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    };
    try {
      await receiveDeliveryException(request.current.body, request.current.key);
      setSaved(true);
      await onSaved();
    } catch (error) {
      if (
        isApiProblem(error) &&
        [
          'validation',
          'forbidden',
          'not_found',
          'locked',
          'unauthorized',
          'incompatible',
          'rate_limited',
        ].includes(error.kind)
      ) {
        request.current = null;
        setLocked(false);
      }
      setProblem(
        isApiProblem(error)
          ? error.message
          : error instanceof Error
            ? error.message
            : 'Delivery could not be saved. Try again.',
      );
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  if (saved)
    return (
      <StatePanel
        title="Delivery problem recorded"
        description={`${usableQuantity} usable units received. Follow up with the supplier from Receiving.`}
        tone="success"
      />
    );
  return (
    <Card>
      <Text
        accessibilityRole="header"
        style={[theme.typography.title, { color: theme.colors.text }]}
      >
        Report a delivery problem
      </Text>
      <View style={{ gap: theme.spacing.sm }}>
        {kinds.map(([value, label]) => (
          <Button
            key={value}
            label={label}
            onPress={() => setKind(value)}
            variant={kind === value ? 'primary' : 'secondary'}
            disabled={locked}
          />
        ))}
      </View>
      {kind !== 'wrong_item' ? (
        <Input
          label="Usable units received"
          keyboardType="number-pad"
          value={usable}
          onChangeText={setUsable}
          editable={!locked}
        />
      ) : null}
      {kind !== 'partial' ? (
        <Input
          label={kind === 'wrong_item' ? 'Wrong units received' : 'Damaged units'}
          keyboardType="number-pad"
          value={rejected}
          onChangeText={setRejected}
          editable={!locked}
        />
      ) : null}
      <Input
        label="What happened?"
        value={notes}
        onChangeText={setNotes}
        maxLength={2000}
        editable={!locked}
      />
      <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
        {kind === 'wrong_item'
          ? 'Wrong goods do not increase this product’s stock.'
          : 'Only usable units increase stock. The issue stays open for supplier follow-up.'}
      </Text>
      {kind === 'partial' && delivery.expectedQuantity === null ? (
        <StatePanel
          title="Expected quantity is missing"
          description="Use the normal check-in for quantities received, or record damaged or wrong goods here."
        />
      ) : null}
      {problem ? (
        <StatePanel title="Delivery was not confirmed" description={problem} tone="error" />
      ) : null}
      <Button
        label={pending ? 'Saving…' : locked ? 'Try again' : 'Save delivery problem'}
        onPress={() => void submit()}
        disabled={!valid || pending}
      />
      <Button label="Cancel" onPress={onCancel} disabled={pending} variant="quiet" />
    </Card>
  );
}
