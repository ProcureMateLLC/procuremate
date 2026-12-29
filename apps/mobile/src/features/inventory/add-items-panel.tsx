import type { MobileItemCreateLine } from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { Input } from '../../components/ui/input';
import { ProductImage } from '../../components/ui/product-image';
import { ScreenHeader } from '../../components/ui/screen-header';
import { ScreenModal } from '../../components/ui/screen-modal';
import { StatePanel } from '../../components/ui/state-panel';
import { loadInventory } from '../../lib/api/inventory';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { TypedItemsForm } from './typed-items-form';

/** Catalog selection prefills only the name; the person must provide the quantity being added. */
export function AddItemsPanel({
  bootstrap,
  roomName,
  submit,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  roomName: string;
  submit: (lines: readonly MobileItemCreateLine[], requestKey: string) => Promise<void>;
}>) {
  const theme = useAppTheme();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const filters = { ...(search.trim() ? { q: search.trim() } : {}), limit: 30 };
  const catalog = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'inventory',
      filters,
    ),
    queryFn: ({ signal }) => loadInventory(filters, { signal }),
    enabled: open && selectedName === null,
  });
  const names = new Set<string>();
  const items = (catalog.data?.items ?? []).filter((item) => {
    const name = item.displayName.trim().toLocaleLowerCase();
    if (names.has(name)) return false;
    names.add(name);
    return true;
  });
  const close = () => {
    if (!pending) {
      setOpen(false);
      setSelectedName(null);
    }
  };
  if (!open)
    return (
      <Button label="Add items to this room" variant="secondary" onPress={() => setOpen(true)} />
    );
  return (
    <ScreenModal visible animationType="slide" onRequestClose={close}>
      <AppScreen>
        <ScreenHeader
          title="Add items"
          onBack={pending ? undefined : close}
          backLabel="Back to room"
        />
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ gap: theme.spacing.lg, padding: theme.spacing.xl }}
        >
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {roomName}
          </Text>
          {selectedName !== null ? (
            <>
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                How many are you adding?
              </Text>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                This adds to any stock already in the room. To replace a count, open the item and
                choose Correct count.
              </Text>
              <TypedItemsForm
                key={selectedName}
                initialName={selectedName}
                onSubmittingChange={setPending}
                submit={async (lines, requestKey) => {
                  await submit(lines, requestKey);
                  setOpen(false);
                  setSelectedName(null);
                }}
              />
              <Button
                label="Choose a different item"
                disabled={pending}
                variant="quiet"
                onPress={() => setSelectedName(null)}
              />
            </>
          ) : (
            <>
              <Input
                label="Search your catalog"
                value={search}
                onChangeText={setSearch}
                maxLength={200}
                autoCorrect={false}
              />
              {catalog.isPending ? (
                <Text accessibilityRole="progressbar" style={{ color: theme.colors.textMuted }}>
                  Loading catalog…
                </Text>
              ) : null}
              {catalog.isError ? (
                <StatePanel
                  title="Catalog could not load"
                  description="Try again, or type the item name below."
                  actionLabel="Try again"
                  onAction={() => void catalog.refetch()}
                />
              ) : null}
              {!catalog.isPending && !catalog.isError && items.length === 0 ? (
                <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                  No matching items. You can type something new below.
                </Text>
              ) : null}
              {items.map((item) => (
                <Pressable
                  key={item.id}
                  accessibilityRole="button"
                  accessibilityLabel={`Add ${item.displayName}`}
                  onPress={() => setSelectedName(item.displayName)}
                  style={({ pressed }) => ({
                    flexDirection: 'row',
                    gap: theme.spacing.md,
                    alignItems: 'center',
                    paddingVertical: theme.spacing.md,
                    borderBottomWidth: 1,
                    borderBottomColor: theme.colors.border,
                    opacity: pressed ? 0.8 : 1,
                  })}
                >
                  <ProductImage name={item.displayName} sourceUrl={null} size={64} />
                  <View style={{ flex: 1, gap: theme.spacing.xs }}>
                    <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                      {item.displayName}
                    </Text>
                    <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                      {item.unit ?? 'Confirm the counting unit on the item'}
                    </Text>
                  </View>
                  <Icon name="chevron" size={18} color={theme.colors.textMuted} />
                </Pressable>
              ))}
              {catalog.data?.nextCursor ? (
                <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                  Search to narrow the catalog results.
                </Text>
              ) : null}
              <Button
                label="Scan something new"
                onPress={() => {
                  close();
                  router.push('/scan');
                }}
              />
              <Button
                label="Type items instead"
                variant="secondary"
                onPress={() => setSelectedName('')}
              />
            </>
          )}
          <Button label="Cancel" onPress={close} disabled={pending} variant="quiet" />
        </ScrollView>
      </AppScreen>
    </ScreenModal>
  );
}
