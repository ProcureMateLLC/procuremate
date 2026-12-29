import { useState } from 'react';
import type { MobileInventoryItem } from '@procuremate/shared-types';
import { ScrollView, Text, View } from 'react-native';
import { Button } from '../../components/ui/button';
import { AppScreen } from '../../components/ui/app-screen';
import { ScreenHeader } from '../../components/ui/screen-header';
import { ScreenModal } from '../../components/ui/screen-modal';
import { Input } from '../../components/ui/input';
import { ProductImage } from '../../components/ui/product-image';
import { setStockLimit } from '../../lib/api/inventory';
import { useAppTheme } from '../../theme/use-app-theme';

export function StockLimitForm({
  itemId,
  par,
  unit,
  onSaved,
  item,
  initiallyOpen = false,
  onClose,
}: Readonly<{
  itemId: string;
  par: number | null;
  unit: string | null;
  onSaved: () => Promise<unknown>;
  item?: MobileInventoryItem;
  initiallyOpen?: boolean;
  onClose?: () => void;
}>) {
  const theme = useAppTheme();
  const [open, setOpen] = useState(initiallyOpen);
  const [draft, setDraft] = useState(par && par > 0 ? String(par) : '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = /^\d+$/.test(draft) && Number(draft) > 0 && Number(draft) <= 2_147_483_647;
  function close() {
    setOpen(false);
    setError(null);
    onClose?.();
  }
  async function save() {
    if (!valid || saving) return;
    setSaving(true);
    setError(null);
    try {
      await setStockLimit({ itemId, par: Number(draft) });
      await onSaved();
      close();
    } catch {
      setError('Could not save the stock limit. Your number is kept — reconnect and try again.');
    } finally {
      setSaving(false);
    }
  }
  if (!open)
    return (
      <Button
        label={par && par > 0 ? 'Edit stock limit' : 'Set stock limit'}
        variant="secondary"
        onPress={() => {
          setDraft(par && par > 0 ? String(par) : '');
          setOpen(true);
        }}
      />
    );
  return (
    <ScreenModal
      visible
      onRequestClose={() => {
        if (!saving) close();
      }}
      animationType="slide"
    >
      <AppScreen>
        <ScreenHeader
          title="Stock limits"
          onBack={saving ? undefined : close}
          backLabel={onClose ? 'Back to stock limits' : 'Back to item'}
        />
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ gap: theme.spacing.lg, padding: theme.spacing.xl }}
        >
          {item ? (
            <View style={{ flexDirection: 'row', gap: theme.spacing.md, alignItems: 'center' }}>
              <ProductImage name={item.displayName} sourceUrl={null} size={72} />
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                  {item.displayName}
                </Text>
                <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                  {[item.room?.name, item.building?.name].filter(Boolean).join(' · ')}
                </Text>
                <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                  {item.quantityOnHand} {item.unit ?? 'units'} on hand
                </Text>
              </View>
            </View>
          ) : null}
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Tell us when this item needs attention.
          </Text>
          <Input
            label={`Minimum to keep${unit ? ` (${unit})` : ''}`}
            value={draft}
            onChangeText={setDraft}
            keyboardType="number-pad"
            editable={!saving}
            hint="ProcureMate recommends a move or purchase when this room falls below this number."
            error={draft !== '' && !valid ? 'Enter a whole number greater than zero.' : undefined}
          />
          {valid ? (
            <View
              style={{
                gap: 6,
                padding: theme.spacing.lg,
                backgroundColor: theme.colors.aquaSoft,
                borderRadius: theme.radii.md,
              }}
            >
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                A clear signal
              </Text>
              <Text style={[theme.typography.body, { color: theme.colors.text }]}>
                With a minimum of {draft}, we’ll flag this room when fewer than {draft}{' '}
                {unit ?? 'units'} remain.
              </Text>
            </View>
          ) : null}
          {error ? (
            <Text accessibilityRole="alert" style={{ color: theme.colors.critical }}>
              {error}
            </Text>
          ) : null}
          <View style={{ gap: theme.spacing.sm }}>
            <Button
              label="Save stock limit"
              disabled={!valid}
              loading={saving}
              onPress={() => void save()}
            />
            <Button label="Cancel" disabled={saving} variant="quiet" onPress={close} />
          </View>
        </ScrollView>
      </AppScreen>
    </ScreenModal>
  );
}
