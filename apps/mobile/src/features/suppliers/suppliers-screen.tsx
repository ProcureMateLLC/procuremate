import { randomUUID } from 'expo-crypto';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { z } from 'zod';

import { ScreenHeader } from '../../components/ui/screen-header';
import { MenuRow } from '../../components/ui/menu-row';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import {
  loadSuppliers,
  saveSupplier,
  removeSupplier,
  type Supplier,
} from '../../lib/api/suppliers';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';

const inputSchema = z.object({
  name: z.string().trim().min(1, 'Enter a supplier name.').max(120),
  website: z.union([z.literal(''), z.url()]),
  contact_email: z.union([z.literal(''), z.email()]),
  notes: z.string().max(2000),
});
type Draft = z.infer<typeof inputSchema>;
const empty: Draft = { name: '', website: '', contact_email: '', notes: '' };

export function SuppliersScreen({
  bootstrap,
  online,
  onBack,
}: Readonly<{ bootstrap: ReadyMobileBootstrap; online: boolean; onBack: () => void }>) {
  if (bootstrap.role === 'staff')
    return (
      <AppScreen>
        <Button label="Back" onPress={onBack} />
        <StatePanel
          title="Manager access required"
          description="Ask a workspace manager to change suppliers."
        />
      </AppScreen>
    );
  return <SupplierList bootstrap={bootstrap} online={online} onBack={onBack} />;
}

function SupplierList({
  bootstrap,
  online,
  onBack,
}: Readonly<{ bootstrap: ReadyMobileBootstrap; online: boolean; onBack: () => void }>) {
  const theme = useAppTheme();
  const client = useQueryClient();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const [search, setSearch] = useState('');
  const query = useInfiniteQuery({
    queryKey: mobileProductQueryKey(scope, 'suppliers', search.trim()),
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => loadSuppliers(pageParam, search, { signal }),
    getNextPageParam: (page) =>
      page.offset + page.items.length < page.total ? page.offset + page.items.length : undefined,
  });
  const [editor, setEditor] = useState<{ id: string | null; key: string } | null>(null);
  const [draft, setDraft] = useState<Draft>(empty);
  const [deleteConfirmation, setDeleteConfirmation] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inFlight = useRef(false);
  const edit = (supplier?: Supplier) => {
    setEditor({ id: supplier?.id ?? null, key: randomUUID() });
    setDraft(
      supplier
        ? {
            name: supplier.name,
            website: supplier.website ?? '',
            contact_email: supplier.contact_email ?? '',
            notes: supplier.notes ?? '',
          }
        : empty,
    );
    setDeleteConfirmation(false);
    setProblem(null);
    setNotice(null);
  };
  const save = async (remove = false) => {
    if (!online || inFlight.current || editor === null) return;
    const parsed = inputSchema.safeParse(draft);
    if (!remove && !parsed.success) {
      setProblem(parsed.error.issues[0]?.message ?? 'Check the supplier details.');
      return;
    }
    inFlight.current = true;
    setPending(true);
    setProblem(null);
    try {
      if (remove && editor.id) await removeSupplier(editor.id);
      else if (parsed.success)
        await saveSupplier(
          {
            ...parsed.data,
            website: parsed.data.website || null,
            contact_email: parsed.data.contact_email || null,
            notes: parsed.data.notes || null,
          },
          editor.id,
          editor.key,
        );
      setEditor(null);
      setNotice(remove ? 'Supplier removed.' : 'Supplier saved.');
      await client.invalidateQueries({ queryKey: mobileProductQueryKey(scope, 'suppliers') });
    } catch (error) {
      setProblem(
        error instanceof Error ? error.message : 'The change could not be saved. Try again.',
      );
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };
  return (
    <AppScreen>
      <ScreenHeader
        title={editor ? (editor.id ? 'Supplier details' : 'Add supplier') : 'Suppliers'}
        onBack={
          editor
            ? () => {
                if (!pending) setEditor(null);
              }
            : onBack
        }
      />
      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 22, paddingBottom: 24, gap: 16 }}
        keyboardShouldPersistTaps="handled"
      >
        {!online ? (
          <StatePanel
            title="Connect to make changes"
            description="Your saved supplier list is available below."
            tone="offline"
          />
        ) : null}
        {notice ? (
          <StatePanel
            title={notice}
            description="Your workspace supplier list is updated."
            tone="success"
          />
        ) : null}
        {editor ? (
          <View style={{ gap: theme.spacing.md }}>
            {(['name', 'website', 'contact_email', 'notes'] as const).map((field) => (
              <Input
                key={field}
                label={
                  field === 'contact_email'
                    ? 'Contact email'
                    : field[0]?.toUpperCase() + field.slice(1)
                }
                value={draft[field]}
                editable={!pending}
                autoCapitalize={
                  field === 'website' || field === 'contact_email' ? 'none' : 'sentences'
                }
                onChangeText={(value) => setDraft((current) => ({ ...current, [field]: value }))}
              />
            ))}
            {problem ? (
              <StatePanel title="Change not saved" description={problem} tone="error" />
            ) : null}
            {deleteConfirmation ? (
              <>
                <StatePanel
                  title="Remove this supplier?"
                  description="This removes the supplier from the workspace. It does not cancel orders."
                />
                <Button
                  label="Confirm removal"
                  disabled={pending || !online}
                  variant="danger"
                  onPress={() => void save(true)}
                />
              </>
            ) : (
              <Button
                label={pending ? 'Saving...' : 'Save supplier'}
                disabled={pending || !online}
                onPress={() => void save()}
              />
            )}
            {editor.id && !deleteConfirmation ? (
              <Button
                label="Remove supplier"
                disabled={pending || !online}
                variant="quiet"
                onPress={() => setDeleteConfirmation(true)}
              />
            ) : null}
            <Button
              label="Cancel"
              variant="quiet"
              disabled={pending}
              onPress={() => setEditor(null)}
            />
          </View>
        ) : (
          <Button label="Add supplier" disabled={!online} onPress={() => edit()} />
        )}
        {!editor && query.isError ? (
          <StatePanel
            title="Suppliers could not refresh"
            description="Try again to load the latest list."
            actionLabel="Try again"
            onAction={() => void query.refetch()}
            tone="error"
          />
        ) : null}
        {!editor ? (
          <Input
            label="Search suppliers"
            value={search}
            maxLength={120}
            onChangeText={setSearch}
            placeholder="Search by supplier name"
          />
        ) : null}
        {!editor && query.isPending ? (
          <StatePanel
            title="Loading suppliers"
            description="Getting your workspace's supplier list."
          />
        ) : null}
        {!editor && query.data?.pages[0]?.total === 0 ? (
          <StatePanel
            title={search.trim() ? 'No suppliers match' : 'No suppliers yet'}
            description={
              search.trim()
                ? 'Try another name or clear the search.'
                : 'Add a supplier to keep their contact details with your stock.'
            }
          />
        ) : null}
        {!editor
          ? query.data?.pages
              .flatMap((page) => page.items)
              .map((supplier) => (
                <MenuRow
                  key={supplier.id}
                  title={supplier.name}
                  detail={supplier.contact_email ?? supplier.website ?? 'Add contact details'}
                  onPress={() => {
                    if (!pending) edit(supplier);
                  }}
                />
              ))
          : null}
        {!editor && query.hasNextPage ? (
          <Button
            label="More suppliers"
            disabled={query.isFetchingNextPage}
            variant="secondary"
            onPress={() => void query.fetchNextPage()}
          />
        ) : null}
      </ScrollView>
    </AppScreen>
  );
}
