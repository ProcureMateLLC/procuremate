import type {
  MobileRequestCompose,
  MobileRequestComposeItem,
  MobileRequestCreateInput,
} from '@procuremate/shared-types';
import { useMemo, useRef, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { AppScreen } from '../../components/ui/app-screen';
import { ScreenHeader } from '../../components/ui/screen-header';
import { ScreenModal } from '../../components/ui/screen-modal';
import { ProductImage } from '../../components/ui/product-image';
import { Input } from '../../components/ui/input';
import { createRequest } from '../../lib/api/requests';
import { isApiProblem } from '../../lib/api/envelope';
import { useAppTheme } from '../../theme/use-app-theme';

interface BasketLine {
  key: string;
  productKey: string | null;
  productName: string;
  quantity: number;
}

export function RequestComposePanel({
  compose,
  onCreate = createRequest,
  onCreated,
}: Readonly<{
  compose: MobileRequestCompose;
  onCreate?: typeof createRequest;
  onCreated: () => Promise<void>;
}>) {
  const theme = useAppTheme();
  const [open, setOpen] = useState(false);
  const [sourceId, setSourceId] = useState(compose.defaultSourceId ?? compose.sources[0]?.id ?? '');
  const [query, setQuery] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [freeformName, setFreeformName] = useState('');
  const [note, setNote] = useState('');
  const [basket, setBasket] = useState<BasketLine[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const [submitted, setSubmitted] = useState<{
    input: MobileRequestCreateInput;
    key: string;
  } | null>(null);
  const locked = submitted !== null;
  const choices = useMemo(() => filterComposeItems(compose, query), [compose, query]);

  const addCatalogItem = (item: MobileRequestComposeItem) => {
    const parsedQuantity = parseQuantity(quantity);
    if (parsedQuantity === null) {
      setProblem('Enter a whole quantity from 1 to 100,000.');
      return;
    }
    setProblem(null);
    setBasket((current) =>
      upsertLine(current, {
        key: item.productKey,
        productKey: item.productKey,
        productName: item.productName,
        quantity: parsedQuantity,
      }),
    );
  };
  const addFreeform = () => {
    const productName = freeformName.trim();
    const parsedQuantity = parseQuantity(quantity);
    if (productName.length === 0) {
      setProblem('Name the item you need.');
      return;
    }
    if (parsedQuantity === null) {
      setProblem('Enter a whole quantity from 1 to 100,000.');
      return;
    }
    const key = `name:${productName.toLocaleLowerCase()}`;
    setProblem(null);
    setBasket((current) =>
      upsertLine(current, {
        key,
        productKey: null,
        productName,
        quantity: parsedQuantity,
      }),
    );
    setFreeformName('');
  };
  const submit = async () => {
    if (inFlight.current) return;
    if (submitted === null && !compose.sources.some((source) => source.id === sourceId)) {
      setProblem('Choose the building that needs this stock.');
      return;
    }
    if (submitted === null && basket.length === 0) {
      setProblem('Add at least one item before sending the request.');
      return;
    }
    const input: MobileRequestCreateInput = {
      fromLocationId: sourceId,
      items: basket.map((line) => ({
        productKey: line.productKey,
        productName: line.productName,
        quantity: line.quantity,
      })),
      ...(note.trim().length === 0 ? {} : { note: note.trim() }),
    };

    const command = submitted ?? { input, key: createComposeKey() };
    setSubmitted(command);
    inFlight.current = true;
    setPending(true);
    setProblem(null);
    setNotice(null);
    try {
      const receipt = await onCreate(command.input, command.key);
      const skipped = receipt.skipped.length;
      setNotice(
        skipped === 0
          ? `${receipt.requested} ${receipt.requested === 1 ? 'request' : 'requests'} sent.`
          : `${receipt.requested} sent; ${skipped} could not be requested.`,
      );
      setBasket([]);
      setNote('');
      setSubmitted(null);
      setOpen(false);
      await onCreated();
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
      )
        setSubmitted(null);
      setProblem(problemMessage(error) ?? 'The request could not be sent. Try again.');
      await onCreated();
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  if (!open) {
    return (
      <View style={{ gap: theme.spacing.sm }}>
        <Button
          disabled={compose.sources.length === 0}
          accessibilityLabel={locked ? 'Check request status' : 'New request'}
          label={locked ? 'Check request status' : 'Request supplies'}
          onPress={() => setOpen(true)}
        />
        {compose.sources.length > 0 ? null : (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            Add an askable building before creating a request.
          </Text>
        )}
        {notice === null ? null : (
          <Text
            accessibilityLiveRegion="polite"
            style={[theme.typography.body, { color: theme.colors.healthy }]}
          >
            {notice}
          </Text>
        )}
      </View>
    );
  }

  return (
    <ScreenModal
      visible
      animationType="slide"
      onRequestClose={() => {
        if (!pending) setOpen(false);
      }}
    >
      <AppScreen>
        <ScreenHeader
          title="Request supplies"
          onBack={() => {
            if (!pending) setOpen(false);
          }}
        />
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ padding: 20, gap: theme.spacing.lg }}
        >
          <View style={{ gap: theme.spacing.lg }}>
            <Text
              accessibilityRole="header"
              style={[theme.typography.title, { color: theme.colors.text }]}
            >
              What do you need?
            </Text>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              Needs stock at
            </Text>
            <View style={{ gap: theme.spacing.sm }}>
              {compose.sources.map((source) => (
                <Button
                  key={source.id}
                  disabled={locked}
                  label={source.name}
                  onPress={() => setSourceId(source.id)}
                  variant={sourceId === source.id ? 'primary' : 'quiet'}
                />
              ))}
            </View>

            <Input
              editable={!locked}
              accessibilityLabel="Find a tracked item"
              label="Find a tracked item"
              onChangeText={setQuery}
              placeholder="Search products"
              value={query}
            />
            <Input
              editable={!locked}
              accessibilityLabel="Requested quantity"
              keyboardType="number-pad"
              label="Quantity"
              onChangeText={setQuantity}
              value={quantity}
            />
            <View style={{ gap: theme.spacing.sm }}>
              {choices.map((item) => (
                <Button
                  key={item.productKey}
                  disabled={locked}
                  label={`Add ${item.productName}`}
                  onPress={() => addCatalogItem(item)}
                  variant="quiet"
                />
              ))}
            </View>

            <Input
              editable={!locked}
              accessibilityLabel="New item name"
              label="Can't find it? Name the item"
              onChangeText={setFreeformName}
              placeholder="Item name"
              value={freeformName}
            />
            <Button disabled={locked} label="Add new item" onPress={addFreeform} variant="quiet" />

            {basket.length === 0 ? null : (
              <View accessibilityLabel="Request basket" style={{ gap: theme.spacing.sm }}>
                {basket.map((line) => (
                  <View
                    key={line.key}
                    style={{
                      gap: theme.spacing.xs,
                      borderBottomWidth: 1,
                      borderBottomColor: theme.colors.border,
                      paddingVertical: theme.spacing.sm,
                    }}
                  >
                    <View
                      style={{ flexDirection: 'row', alignItems: 'center', gap: theme.spacing.md }}
                    >
                      <ProductImage name={line.productName} sourceUrl={null} size={44} />
                      <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                        {line.quantity} × {line.productName}
                      </Text>
                    </View>
                    <View
                      style={{ flexDirection: 'row', gap: theme.spacing.sm, alignItems: 'center' }}
                    >
                      <Button
                        accessibilityLabel={`Decrease ${line.productName}`}
                        label="-"
                        disabled={locked || line.quantity <= 1}
                        variant="secondary"
                        onPress={() =>
                          setBasket((current) =>
                            current.map((item) =>
                              item.key === line.key
                                ? { ...item, quantity: item.quantity - 1 }
                                : item,
                            ),
                          )
                        }
                      />
                      <Button
                        accessibilityLabel={`Increase ${line.productName}`}
                        label="+"
                        disabled={locked || line.quantity >= 100_000}
                        variant="secondary"
                        onPress={() =>
                          setBasket((current) =>
                            current.map((item) =>
                              item.key === line.key
                                ? { ...item, quantity: item.quantity + 1 }
                                : item,
                            ),
                          )
                        }
                      />
                    </View>
                    <Button
                      disabled={locked}
                      label={`Remove ${line.productName}`}
                      onPress={() =>
                        setBasket((current) => current.filter((item) => item.key !== line.key))
                      }
                      variant="quiet"
                    />
                  </View>
                ))}
              </View>
            )}

            <Input
              editable={!locked}
              accessibilityLabel="Request note"
              label="Note (optional)"
              onChangeText={setNote}
              placeholder="Anything the fulfiller should know"
              value={note}
            />
            {locked && !pending ? (
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                This request may have been received. Check its status before changing the basket or
                sending another request.
              </Text>
            ) : null}
            {problem === null ? null : (
              <Text
                accessibilityRole="alert"
                style={[theme.typography.caption, { color: theme.colors.critical }]}
              >
                {problem}
              </Text>
            )}
            <Button
              disabled={pending}
              label={pending ? 'Sending…' : locked ? 'Try again' : 'Send request'}
              onPress={() => {
                void submit();
              }}
            />
            <Button
              disabled={pending}
              label={locked ? 'Back to requests' : 'Cancel'}
              onPress={() => {
                setOpen(false);
                setProblem(null);
              }}
              variant="quiet"
            />
          </View>
        </ScrollView>
      </AppScreen>
    </ScreenModal>
  );
}

function filterComposeItems(
  compose: MobileRequestCompose,
  query: string,
): MobileRequestComposeItem[] {
  const normalized = query.trim().toLocaleLowerCase();
  const candidates = normalized.length === 0 ? compose.usuals : compose.catalog;
  return candidates
    .filter(
      (item) =>
        normalized.length === 0 || item.productName.toLocaleLowerCase().includes(normalized),
    )
    .slice(0, 12);
}

function upsertLine(lines: BasketLine[], next: BasketLine): BasketLine[] {
  const existing = lines.findIndex((line) => line.key === next.key);
  if (existing < 0) return [...lines, next];
  return lines.map((line, index) => (index === existing ? next : line));
}

function parseQuantity(value: string): number | null {
  const quantity = Number(value);
  return Number.isInteger(quantity) && quantity >= 1 && quantity <= 100_000 ? quantity : null;
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

function createComposeKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `request-create-${globalThis.crypto.randomUUID()}`;
  }
  return `request-create-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
